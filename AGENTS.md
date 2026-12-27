# AGENTS.md — Omni 项目开发指南

> 本文件是 Omni 项目内所有 AI 协作 Agent（Claude Code / Codex / opencode / 本仓库的 omni 自身）的开发指南。
> 本文件保持**精简**（每次会话首轮完整加载，目标 <40KB）；逐文件说明、TUI 实现细节、工具/命令全表见 [`Doc/agents-reference.md`](Doc/agents-reference.md)，历史迭代记录、路线图全文、发布流程等详见文末「文档地图」。

## 项目是什么

Omni 是一个 **Agent 工程**（终端型 AI 编程助手）。
当前为 **1.0 阶段（Beta 功能完备 + 行业标配补齐）**：单 Agent 循环 + 基础工具集 + 安全护栏 + 上下文管理 + 子代理/并行/编排 + MCP 外部工具（tools/resources/prompts/instructions/HTTP+OAuth）+ 记忆系统/会话持久化/技能系统 + 全屏 TUI + **本地后端服务与 Web 界面（`omni web`）+ Electron 桌面应用（mac/win/linux）+ 纯终端 CLI 模式（`omni mini`，Codex CLI 形态）+ 统一共享 Server（`omni server`，TUI/mini/exec/Web/Electron 共用 broker，`--local` 回退）+ `omni bot` 菜单栏/托盘常驻、全局快捷键唤起（无边框透明圆角悬浮窗，初始为单输入框）**，无框架依赖（裸 OpenAI SDK + 主循环）。路线图基础项与 1.0 定义项已全部完成（含 /rewind 三模式 code/chat/both），仅剩进阶项：SWE-bench 评测、Windows 原生沙箱（见 `Doc/roadmap.md`）。2026-09 市场对齐批次（动态工作流/插件系统/后台子代理与远程接入/MCP elicitation·sampling/AI 自动审批/会话 pin·archive·/cd/Vim/LSP/密钥脱敏）见 `Doc/TODO.md` 第二部分 I 节。

设计理念：
- **认知优先**：代码是认知梳理对话（见仓库根目录 `Agent开发认知梳理.md`）的落地，保持最小可读，不为"架构好看"引入抽象；
- **可替换后端**：通过 `OMNI_BASE_URL` 兼容所有 OpenAI 协议的服务（OpenAI / DeepSeek / 智谱 / Moonshot 等）。

## 常用命令

CLI 帮助：`omni help` / `omni --help` 显示简洁导航，首页单列远程与配对（`web auth set / pair / web --tunnel / service`）；`omni help <主题>` 展开 `exec / mini / web / sessions / commands / interactive / options / config`，`remote / pair` 主题指向 Web 与远程帮助，`omni help all` 查看全部；加 `--lang zh` 查看中文。交互内 `/settings help` 按类别列出斜杠命令。

```bash
npm run dev -- "<任务>"   # 开发运行（tsx 直接执行）
omni update                 # 更新最新稳定版（npm 保留原前缀；独立二进制校验后替换）
omni update --check         # 只检查版本；不需要 API Key，不修改安装
npm run typecheck         # TypeScript 类型检查
npm run build             # typecheck + tsc 编译 + bun 打包单文件（dist/）
npm start -- "<任务>"     # 运行 tsc 产物（node dist/index.js）
npm run mock              # 启动本地 mock API 服务器（无 Key 端到端验证，端口 8787）
npm run dev:tui -- "<任务>"   # TUI 全屏模式（bun + 真实 TTY）
npm run dev:mini             # 纯终端 CLI 模式（Codex CLI 形态；不带参数 = 交互会话；bun/TTY 下也不进全屏 TUI）
npm run tui:snapshot      # TUI 快照验证（无 TTY，内存渲染断言）
npm run dev:web           # Web 服务（本地后端 + 网页界面，默认 3080 端口，不自动开浏览器）
npx tsx src/index.ts web auth set   # 设置 Web 登录账号密码（scrypt 哈希写全局配置）
npx tsx src/index.ts web --host 0.0.0.0 --tunnel   # 局域网直连 / Cloudflare 快速隧道（需先设置密码）
npx tsx src/index.ts pair                           # 局域网配对：终端链接 + 二维码（一次性配对码）
npx tsx src/index.ts service install --tunnel omni  # 安装 Web+隧道登录服务（macOS LaunchAgent）
npx tsx src/index.ts service start|stop|status|enable|disable|uninstall
npm run web:sync          # 构建 vendor.js + 同步 web/ 静态资源到 src/web/assets.ts（bundle 内嵌副本；开发热更新不需要——server 优先从 web/ 目录读取）
npm run probe:web         # Web 服务 e2e 探针（mock 离线：对话流/审批/提问/取消/模型切换/会话管理）
npm run probe:bot         # 共享 Server + bot e2e（broker/工作区隔离/SSE 重放/审批恢复/远程代理，21 项）
npm run probe:desktop-capture # 桌面附件经共享 Server 到 Chat/Responses 的传输与历史恢复验收
npm run probe:memory      # 记忆写工具注册/只读拒绝/文件变化后同会话复核验收
npm run probe:pet-ui      # Electron 真实 DOM：方向注视、提醒去重、拖动、隐藏与减少动态效果
npm run test:desktop      # Electron bot 单元测试（托盘/快捷键/窗口/通知/路径）
npm run electron:dev      # Electron 桌面应用（开发：bundle 后端 + electron 窗口）
npm run dev:bot           # 开发模式启动菜单栏/托盘 bot（electron . --bot；别名 electron:bot）
npm run electron:build    # Electron 桌面应用打包（npm run web:sync + bundle + electron-builder）
omni bot                  # 安装版：唤起桌面托盘助手（OMNI_DESKTOP_PATH 可指定安装位置）
omni pet show|hide|status  # 桌面宠物显示/隐藏；status 只读取已有 broker 的任务快照
omni server status|start|stop   # 共享 Server 生命周期（--force 可取消运行中任务后停止）
omni --local "<任务>"     # 不连接共享 Server，进程内独立运行（OMNI_LOCAL=1 等价）
omni --server <url>      # 连接显式共享 Server（HTTPS；令牌用 OMNI_SERVER_TOKEN）
npm run eval              # 评估：真实 API 跑任务集 + 完成率报告（eval-report.json）
npm run eval:mock         # 评估：离线 mock（确定性，可进 CI）
npm run dev -- exec "<任务>" --output-format json   # Headless：stdout 只出结果、进度走 stderr（可 | jq / 管道分支）
npm run dev -- mcp-server # Headless：作为 MCP server（omni_exec / omni_reply 工具）
npm run dev -- preset browser # 能力一键预设：浏览器自动化双雄 MCP 写入全局配置
npm run dev -- plugin list    # 插件管理：install/list/enable/disable/remove（plugin.json 打包技能/子代理/hooks/MCP）
npm run models:snapshot   # 模型能力快照重建（models.dev → src/config/model-context-snapshot.ts）
npm run dev -- "spec <特性>" # /spec 规格三件套（requirements-EARS/design/tasks 落盘 .omni/specs/）
npx tsx scripts/eval/run-headless-eval.ts # headless 结构化评测（含 token/成本/空转/失败类别报告）
curl -fsSL <release>/scripts/install.sh | sh # 一键安装原生二进制（零依赖，含 TUI）
```

> ⚠️ **打包需要 bun**（`bundle` / `compile` / `npm pack` 的 prepack 都会调用 bun）：`bun --version` 验证。开发运行（`dev`）不需要。


## 构建与发布（三种产物）

| 产物 | 命令 | 说明 |
|---|---|---|
| `dist/omni.cjs`（~3.1MB） | `npm run bundle` | **单文件 JS 包**（内联 openai SDK），需 Node ≥18；npm 安装即用此文件 |
| `release/omni`（~57M） | `npm run compile` | **原生二进制**（bun compile，含运行时，零依赖、无需 Node），平台相关（arm64/x64），适合直接分发；macOS 自动 ad-hoc 重新签名（`scripts/sign-macos.mjs`） |
| `omni-<版本>.tgz` | `npm pack` | **npm 安装包**（自动 prepack 构建），`npm install -g omni-0.1.0.tgz` 全局安装后可直接用 `omni` 命令 |

打包注意：
- 原生二进制输出到 `release/`（已 gitignore），**不进 npm 包**（平台相关）；
- npm 包只发布 `dist/`（`files` 字段），体积约 150K；
- 全局安装测试：`npm install -g ./omni-0.1.0.tgz --prefix <前缀>`。

**GitHub Actions 自动发布**（`.github/workflows/release.yml`）：推送 `v*` tag → 五平台矩阵构建（原生二进制）+ Electron 四平台打包（zip/exe/AppImage）→ GitHub Release 附 10 产物 + npm 平台子包/主包自动发布（Secrets 需 `NPM_TOKEN`）。平台包安装验证对 registry 延迟最多重试约 15 分钟（60 × 15s，不含安装耗时），非 404 类错误立即失败。**完整流程与关键坑**（musl 补装、Electron 镜像、发布脚本、版本重发策略）见 `Doc/release-guide.md`。
## 配置（配置文件 + 环境变量 + CLI 参数）

参考 opencode 的配置体系，支持 JSON / **JSONC**（带注释）。

**优先级（低 → 高）**：默认值 → 全局配置 → 项目配置 → 自定义配置 → 环境变量 → CLI 参数

| 层级 | 位置 | 说明 |
|---|---|---|
| 全局配置 | `~/.config/omni/omni.json` | 用户级默认（尊重 `XDG_CONFIG_HOME`） |
| 项目配置 | `omni.json` / `omni.jsonc` | 从当前目录向上找，最近的生效；git 根与 home 为边界 |
| 自定义配置 | `OMNI_CONFIG` 环境变量 或 `--config <路径>` | 显式指定 |
| 环境变量 | `OMNI_API_KEY` / `OMNI_BASE_URL` / `OMNI_MODEL` / `OMNI_MAX_STEPS` / `OMNI_SHOW_THINKING` / `OMNI_PERMISSION` / `OMNI_LOCAL` / `OMNI_DEBUG` | 覆盖配置文件；`OMNI_LOCAL=1` 等价 `--local`；`OMNI_DEBUG=1` 打印发往 LLM 的完整请求体 |
| CLI 参数 | `-m, --model <名称>` | 最高优先级 |

**配置字段**：

```jsonc
{
  "model": "deepseek-chat",              // 模型名（默认 gpt-4o-mini）
  // 端点/密钥只认下方 providers 分组（或环境变量 OMNI_BASE_URL / OMNI_API_KEY）——配置文件不再解析顶层 baseURL/apiKey/userAgent
  "maxSteps": 50,                         // Agent 最大循环步数（防死循环兜底；典型任务 15 次内完成）
  "showThinking": true,                   // 展示思考过程（默认 true；false 关闭终端显示，仍落盘 .omni/last-thinking.md）
  "permission": "safe",                  // 安全护栏权限分级：full（任意命令直通）/ safe（危险命令询问，默认）/ ask / read
  "dangerousPatterns": [],               // 危险命令扩展正则（可选）：内置清单之外的命令在 safe 及以上档位触发审批
  "sandbox": "off",                      // OS 级沙箱：off（默认）/ read-only / workspace-write / danger-full-access（macOS sandbox-exec / Linux bwrap·firejail 包裹 run_command；Windows 原生未支持→沙箱启用时默认 fail-closed）
  "sandboxFailClosed": true,             // 沙箱启用（read-only/workspace-write）时**默认 true**：无沙箱原语/网络无法内核强制则拒绝执行；显式 false 退回降级（不安全）；sandbox=off / danger-full-access 不受影响
  "repoMap": true,                       // 代码库结构感知：首轮注入紧凑符号地图（函数/类/常量，默认 true）
  "repoMapMaxSymbols": 200,              // repo map 符号上限
  "webAuth": { "username": "omni", "passwordHash": "scrypt$…", "secret": "…", "sessionDays": 30 }, // Web 账号密码（omni web auth set 生成；局域网/隧道/小程序；口令只存哈希）
  "webFetchDomains": [],                 // web_fetch 工具域名允许列表（空 = 全部允许）
  "webSearchApiKey": "",                 // web_search 工具 API key（Brave Search；缺省回退环境变量 BRAVE_API_KEY）
  "auditLog": true,                       // 写审计日志（~/.config/omni/audit.log；默认 true）
  "agentsFile": true,                     // 项目记忆 AGENTS.md：每次会话首轮**嵌套加载**所有层级的 AGENTS.md（从 cwd 向上到 git 根/home 边界，越贴近 cwd 权重越高；默认 true）
  "globalAgentsFile": true,               // 全局记忆 ~/.config/omni/AGENTS.md：跨项目用户偏好，排在项目记忆之前（级联；默认 true）
  "autoMemory": true,                     // 交互模式退出时把新偏好自动追加进全局记忆（默认 true；单次任务不触发）
  "summarizeAt": 40,                      // 长对话摘要压缩阈值（消息数；0 = 关闭）
  "redactSecrets": true,                  // 密钥脱敏（2026-09）：会话 JSONL / 回放时把 sk-*/Bearer/AWS 等替换为 [REDACTED]（默认开）
  "autoReview": false,                    // AI 自动审批（2026-09，对标 Codex --approve-for-me）：需要审批的操作先经模型审阅，失败回退人工；不改变权限/沙箱边界
  "vimMode": false,                       // TUI 输入框 Vim 键位（2026-09）：Esc normal / i insert；/vim 运行时切换
  "maxConcurrentSubagents": 4,           // delegate 子代理并发上限（2026-09，前后台共享信号量，超限排队）
  "plugins": ["my-plugin"],              // 启用的插件（2026-09）：~/.config/omni/plugins/<名>/plugin.json，加载 skills/agents/hooks/mcpServers；可执行插件 "executable" 导出 commands/hooks/tools（仅信任目录）
  "commands": { "review": { "template": "请审查：$ARGUMENTS", "description": "代码审查" } }, // 自定义命令（OpenCode ConfigCommand / Codex reusable prompts 对等；Markdown/插件/config；$ARGUMENTS/$1..$N、!`shell`；旧字段 command 兼容）
  // 手动覆盖上下文窗口（单位 token，如 512000 = 512K；缺省跟随模型自动；/context 256|400|512|750|1000|默认 调整并持久化）
  // "contextLimit": 512000,
  "preloadFiles": true,                   // 预载任务文本中出现的相关文件（默认 true）
  "allowSubagents": true,                 // 启用子代理 delegate 工具（默认 true）
  "skills": true,                          // 启用技能（SKILL.md）发现与 skill 工具（默认 true）
  "reasoningEffort": "medium",             // 当前模型思考级别（reasoning_effort；不配置 = 不带该参数，用模型默认）
  "reasoningEffortOptions": ["low", "medium", "high", "xhigh", "max"], // /variants 思考级别选项——优先级：不写=查表（models.dev）→ 未命中回退默认档位（low/medium/high/xhigh/max + none/auto）；写了（含空数组=明确关闭）则最高优先
  "statuslineAlign": "center",             // 兼容保留（底部状态行已移除，忽略）
  "attention": { "notifications": false, "method": "auto", "condition": "unfocused" }, // Attention 终端通知（OpenCode attention / Codex notification 对等；TUI/mini/console 失焦（TUI renderer / DECSET 1004 焦点上报）或 always 时写 OSC9/OSC777/BEL，auto 按终端检测）
  "architect": "gpt-5",                  // 模型路由：/plan 计划模式用强模型（缺省回退当前模型）
  "editor": "gpt-5-mini",                // 模型路由：执行阶段用轻模型（缺省回退当前模型）
  "providers": {                      // 多模型端点（/model 切换）——**端点/密钥的唯一格式**（旧版扁平 models 表与顶层 baseURL/apiKey/userAgent 解析已移除）：
                                      //   一个网关挂多模型，baseURL/apiKey 只写一次；模型条目缺省字段回退网关；
                                      //   分组级 headers：自定义请求头（设置→模型配置可编辑）——值支持 {sessionId}/{session} 占位符 = 当前会话 id
                                      //   （OpenCode Go 等网关要求的 x-opencode-session 在此配置，请求发出前解析、并发会话互不串号）；
                                      //   per-model variants：reasoningEffortOptions = 该模型 /variants 面板支持的思考级别选项、reasoningEffort = 当前级别——缺省回退顶层同名字段；
                                      //   /model 切换到该模型自动带出（面板/请求同步），/variants 切换持久化到 providers."<组>".models."<名>".reasoningEffort（仅该模型生效）
                                      //   命名 variants（1.0）：variants = { id: { description?, reasoningEffort?, body?, headers? } } 请求叠加层，variant = 当前选中 id；/variants 面板同时列出思考级别和命名 variants
                                      //   apiModel = 发给 API 的真实模型名（目录友好名 ≠ API 名），displayName = 面板显示名，limit/modalities/capabilities = 元数据
                                      //   protocol = 传输协议 completions（默认，/chat/completions）/ responses（/responses；muse-spark 等 Responses-only 模型，未配时按名自动走 responses，Chat 400 协议不支持也会自动切一次）/ anthropic（/anthropic/v1/messages；DeepSeek 兼容扩展模式，声明 deepseek_web_search/read_url 服务端工具并消费 server_tool_use + web_search/web_fetch 结果流，read_link 调用/签名结果随历史回传）
                                      //   端点兜底只来自环境变量 OMNI_BASE_URL / OMNI_API_KEY；模型名带 / 时改挂 "<网关>/<模型>"
    "bigmodel": { "baseURL": "https://open.bigmodel.cn/api/paas/v4", "apiKey": "sk-glm", "models": { "glm-4-flash": { … } } }
  },
  "mcpServers": {                         // MCP 外部工具（可选）：{ 名称: { command, args?, env? } | { url, headers? }；enabledTools?/disabledTools? 白黑名单；defaultToolsApprovalMode? = auto|prompt|writes|approve }
    "demo": { "command": "node", "args": ["scripts/mock-mcp.mjs"] }
  },
  "hooks": {                              // Hooks 生命周期自动化（可选，对标 Claude Code）：{ 事件: [{ matcher?, command, timeoutMs? }] }
    // 事件：UserPromptSubmit（改写 prompt）/ PreToolUse（JSON 返回 decision:block 硬拦截 + updatedInput 改写参数）/ PostToolUse（hookSpecificOutput 回传上下文）/ Stop（block 要求继续修）/ Notification
    "PostToolUse": [
      { "matcher": "write_file", "command": "sh scripts/lint-hook.sh", "timeoutMs": 30000 }
    ]
  }
}
```

示例文件：`omni.example.jsonc`（复制为 `omni.json` 使用）。API Key 也兼容 `OPENAI_API_KEY`。

## 架构速览

### 模块分层

> 完整 `src/`/`scripts/` 逐文件说明、TUI 渲染实现要点、工具与斜杠命令全表见 [`Doc/agents-reference.md`](Doc/agents-reference.md)。

- **入口与客户端**：`src/index.ts`（CLI 调度：main / exec / mcp-server / web / doctor / completion / review / resume / fork / 会话归档 / mcp 子命令）→ `main.ts` 参数调度 → `client.ts` 按模型端点建 OpenAI 客户端（`/model` 切换重建；`ModelRuntime` 共享引用让主循环/子代理同步）；headless `omni exec` 与 MCP server 在 `src/exec.ts`；CLI 分层帮助在 `src/cli/help.ts`，console / TUI 启动入口共用，先于配置加载与终端初始化。
- **Agent 核心** `src/agent/`：`loop.ts` 主循环；`context.ts` 全局/项目记忆级联注入 + 相关文件预载 + 长对话摘要压缩；`messages.ts` / `thinking.ts`；`session.ts` 会话 JSONL 落盘；`undo.ts` 撤销 + 重做；`subagent.ts` / `subagent-registry.ts` 子代理与 Agent View；`orchestrate.ts` 动态工作流 + `/goal`；`team.ts` 共享看板；`memory.ts` 记忆；`skill.ts` 技能；`redact.ts` 密钥脱敏；`events.ts` / `trace.ts` 轨迹。
- **工具** `src/tools/`：静态 8 个（read_file / write_file / edit_file / list_directory / search_code / run_command / skill / lsp）+ 运行时注入（memory_search / memory_read / memory_update / delegate / ask_user / task_board / send_message / web_search / web_fetch / MCP `<server>_<tool>`）。
- **安全** `src/safety/`：`index.ts` 统一闸门（policy 判定 + 审批 + 审计）、`policy.ts` 权限分级与危险命令检测、`trust.ts` 工作区信任、`sandbox.ts` OS 沙箱、`audit.ts` 审计、`auto-review.ts` AI 自动审批。
- **共享服务** `src/server/`：`broker.ts`（单用户 broker + 工作区子进程/token/文件锁）· `manager.ts`（发现与启动）· `discovery.ts`（server.json/规范工作区）· `proxy.ts`（远程代理与认证边界）· `client.ts`（SSE 长轮询/会话/审批/提问）· `terminal.ts`（TUI/mini/console 共用输入与回放）· `acp.ts`（ACP stdio 转发）。`omni web` 默认确保 broker；`--local` 回退进程内。
- **前端/渲染**（同一运行时，多套 Output）：`ui.ts` + `cli/`（console / interactive / mini）· `src/tui/`（全屏 OpenTUI，命令式渲染；**改前必读 `Doc/tui-architecture.md`**）· `src/web/`（REST + SSE 本地后端）· `electron/`（桌面应用；`--bot` 托盘/全局快捷键、`bot-utils.cjs` 设置与窗口校验）。
- **配置** `src/config/`：分层加载（默认 → 全局 → 项目 → 自定义 → 环境变量 → CLI）+ JSONC + `model-context.ts` 模型能力查表（`/settings models refresh` 热替换）。
- **扩展**：`src/hooks/` 生命周期自动化 · `agent/plugins.ts` 插件系统（含可执行插件运行时）· `agent/custom-commands.ts` 自定义命令（Markdown/插件/配置）· `agent/automations.ts` 定时自动化（at/every/cron + prompt/shell，Web/共享 Server 调度）· MCP `tools/mcp.ts` + `mcp-oauth.ts`。

### 核心循环（src/agent/loop.ts）

```
for step in 1..maxSteps:
  1. 流式调用 LLM（携带全部历史消息 + 系统提示词）
  2. 无工具调用 → 输出最终回答，结束
  3. 有工具调用 → 解析 JSON 参数 → **并行执行**（Promise.all）
     · 每个调用先过 Safety 闸门（权限分级 + 审批 + 审计）
  4. 结果按原顺序以 role=tool 回传 → 回到 1
```

关键机制：
- **自我纠错**：工具执行失败/被拒时，错误信息作为工具结果返回给模型，由模型自己修正；
- **安全护栏**：每个工具调用（含 MCP 外部工具与子代理）过 `Safety.gate`——权限分级（full 直通/safe 危险命令询问/ask 全询问/read 只读）+ 审批 UI（console readline / TUI 审批卡片，管道模式自动拒绝）+ OS 沙箱（沙箱启用时默认 fail-closed，`sandboxFailClosed` 缺省 true）+ 审计日志；
- **并行工具**：一次响应的多个 tool_calls 并发执行（Promise.all），结果按调用顺序回传；
- **截断**：工具结果超过 8000 字符会被截断并提示模型"用 read_file 定向获取"，防止上下文被撑爆；
- **防死循环**：`maxSteps` 上限（默认 50；典型任务 15 次内完成，20 对复杂任务偏紧）。

## 对 AI Agent 的协作规范

1. **改代码前先读**相关文件，不要凭空猜测；
2. 遵守现有风格：TypeScript strict、ESM（NodeNext）、无框架依赖、中文注释 + 英文命名；
3. **保持 MVP 简洁**：能不加抽象就不加；新功能先写直白代码，出现明显重复再考虑提炼；
4. **修改工具时**：必须同步更新 `tools.ts` 中的 JSON Schema 与 `description`（description 是写给模型看的说明书，直接决定模型会不会用）；
5. **架构或命令有变化时**：同步更新本文件，并在 `Doc/evolution-log.md` 追加一行；
6. 涉及破坏性操作（删文件、全局安装、git 推送等）前先与用户确认。

## 路线图（摘要）

> 全部历史条目见 `Doc/roadmap.md`；可做事项 backlog 与 1.0 规划（调研/差距矩阵/发布工程）见合并后的 `Doc/TODO.md`。

- [x] **MVP → 完整能力（已完成）**：Agent 循环 + 工具 + mock e2e → 安全护栏（权限分级/审批/审计/工作区信任/OS 沙箱 2.0）→ 上下文管理（截断/摘要压缩/预载）→ 评估体系 → CLI/TUI → MCP（双传输/Resources/Prompts/OAuth/通知流）→ 子代理与编排 → 记忆系统（嵌套 AGENTS.md/渐进披露/TTL/结构化）→ 会话持久化/检查点/撤销 → 技能系统 → Web/Electron 多前端 → Headless 与 CI（协议冻结 + omni-action）→ **1.0**（providers 模型层/Web 多会话并发/子代理 worktree 隔离/Hooks 扩展/压缩 2.0/LSP 反馈/预设/规格/遥测/eval 成本报告/发布工程）
- [x] **2026-09 市场对齐批次（第一百七十八次）**：动态工作流 / Mission 编排（task_board + send_message + 并发预算 + `/team`）· 插件系统（plugin.json + `omni plugin` + 运行时加载）· 后台子代理 + `/tasks` + Web 远程令牌 · MCP elicitation/sampling + 2026-07-28 分页发现 + DCR/CIMD · AI 自动审批（autoReview）· 会话 pin/archive/`/cd`/Vim/LSP/密钥脱敏 · 修复 MCP 子进程阻止退出（stdio unref）
- [x] **2026-12 上游对齐 · Batch 1**：TUI `Ctrl+P` 全局命令面板（`TUI_COMMANDS` 派生、模糊搜索、草稿隔离、键鼠/共享转发/运行中排队）· Web `Cmd+K` 统一“搜索一切”（会话/命令/文件/设置，异步防竞态）并补齐 Web 命令补全与快捷键目录 · TUI/CLI/mini `/copy` 目标选择器（整条回复/代码块/引用与参数）· CLI `/thinking` · TUI `/pwd` `/warnings` `/rollout` `/recap` `/stop` 与 Web `/recap`。审计基线与后续批次见 `Doc/upstream-alignment-2026-12.md`。
- [x] **2026-12 上游对齐 · Batch 2（源码复刻）**：直接对照 Codex / OpenCode / DeepSeek chat-demo 开源源码：mini 转录展开 F3/Ctrl+F 查找与 Alt+R raw（`mini-expand.ts`）、审批「拒绝并说明…」反馈回传（`ApprovalResponse` 贯通 Safety/Server/Web/mini）· TUI 可配置 `keybinds`/leader 与 `/keymap` 捕获面板（`src/tui/keymap.ts`，保留 Ctrl+X 默认绑定）· Web 深度思考/智能搜索开关（`reasoningEffort`/`webSearch` 工具过滤与持久化）、消息级编辑/重新生成（`editIndex`/`regenerate` 截断重跑）、侧栏时间分组与 DeepSeek 风格思考标题。详见 `Doc/upstream-alignment-2026-12.md` 第四节与 `Doc/evolution-log.md`。
- [x] **2026-12 上游对齐 · Batch 3（源码复刻）**：TUI 终端标题配置化（`terminal.title`、`Omni | <title>`、>40 截 37+…、退出清空）、可配置 `tui.statusLine` 与 `/settings statusline` 面板、模型 Picker 搜索/收藏/最近/variant 徽标（`favoriteModels`/`recentModels`）；mini 可配置 `mini.statusLine` + Codex 动态终端标题（`activity/thread-name/project-name`、`[ ! ] Action Required`）与 Ctrl+V 剪贴板图片粘贴（`clipboard-image.ts`）；Web 解析 `web_search`/`web_fetch` 来源，工具卡「已阅读 N 个网页」+ 站点 chips + 右侧来源面板。详见 `Doc/upstream-alignment-2026-12.md` 第五节。
- [x] **2026-12 上游对齐 · Batch 4（源码复刻）**：Web 继续生成（`continueIndex`、`continue.start`、仅最后一条可续写、前缀合并入同一条回复）与历史 ZIP 导出/导入（`src/web/archive.ts`，`GET /api/history/export` / `POST /api/history/import`、设置「数据」页、`export_format_version: 3` 兼容 DeepSeek chat-demo 归档并可回导保真）；TUI Ctrl+V 剪贴板图片粘贴（`src/tui/images.ts`、vision 附件、4 张上限、`[图片]` 文本内联预览、排队保留图片）。详见 `Doc/upstream-alignment-2026-12.md` 第五之二节。
- [x] **2026-12 上游对齐 · Batch 5（源码复刻）**：Web 消息版本分支（`src/web/branches.ts` + `${session}.jsonl.branches.json` 侧车：编辑用户新建同级 Turn 保留旧分支、重新生成新增回复版本、旧回答及其后续子分支保留；`selectBranch` 原子重建当前路径并广播 `branch.changed`；历史用户/助手消息显示 `‹ 1 / N ›` 切换器）。详见 `Doc/upstream-alignment-2026-12.md` 第五之三节。
- [x] **2026-12 上游对齐 · Batch 6（源码复刻）**：TUI 会话查找（`session.find` `<leader>f,super+f`：增量输入/匹配计数/高亮/滚动/Enter·Shift+Enter 导航）、键盘选区与语义复制（`transcript.select` F6，`y` Markdown / `h` HTML）、原始输出模式（`transcript.raw` Alt+R）；服务端持久输入队列（`src/web/inbox.ts` 侧车 JSONL、`/api/sessions/:id/inbox` CRUD/take/reorder、`inbox.updated`、completed 自动出队/取消保留/重启唤醒、`/send` 迁移）+ Prompt Stash（`src/agent/prompt-stash.ts`、`/api/stash`、TUI `prompt.stash*` 可配置动作、Web Stash 弹窗）+ Web 队列 Take Back（空输入框回填，有草稿入 Stash 不覆盖）。详见 `Doc/upstream-alignment-2026-12.md` 第五之四节。
- [x] **2026-12 上游对齐 · Batch 7（源码复刻）**：跨端主题系统（`src/theme/catalog.ts` 内置 opencode/tokyonight/gruvbox/catppuccin/nord/dracula + 全局/项目 `.opencode|.omni/themes/*.json` 自定义主题，兼容原生/OpenCode V1/V2 desktop 格式）；TUI `/settings theme` 搜索过滤、↑↓/鼠标高亮即预览、Enter 持久化 `config.theme`、Esc 还原，`themeFor` 映射命名色板；Web `/api/themes` + `status.themeName` + `/api/settings {themeName}`、设置主题页命名主题搜索/预览 CSS 变量/提交/还原。详见 `Doc/upstream-alignment-2026-12.md` 第五之五节。
- [x] **2026-12 上游对齐 · Batch 8（源码复刻）**：TUI 模型 Picker 变体同选（选模型后 `buildModelVariantMenu` 二级面板选择 `默认`/思考级别/命名 variants，持久化 variant）与 `Tab`/`Shift+Tab` Provider 过滤；TUI pending 队列接入持久 inbox（`src/tui/pending-inbox.ts`：共享 Server `/inbox` `source='tui'` + `inbox.updated` 同步/本地侧车 `<session>.inbox.jsonl`，服务端自动出队跳过 TUI 条目避免双发）；Web 消息附件卡片（`MessageFile` 对等：图片缩略图/失败态/文件卡/点击预览）；ZIP 导出/导入图片原件（`FILE` 片段 + `chat_sessions/{sid}_files`）与分支树（`omni_branches` 侧车恢复）。详见 `Doc/upstream-alignment-2026-12.md` 第五之六节。
- [x] **2026-12 上游对齐 · Batch 9（源码复刻）**：Web 回复步骤时间线（`web/timeline.js` 纯逻辑 + `.reply-area` 可折叠标题「正在思考/已思考（用时 N 秒）/正在搜索/正在浏览网页/已停止」，思考与 web_search/web_fetch 统一归并，wip/done/failed/empty/stopped 状态与来源面板）；导出选项弹窗（OpenCode `dialog-export-options`：Markdown/JSON、project/temp、Thinking/Tools/Sanitize、复制/保存结果弹窗；`src/web/session-export.ts` + 导出路由 location 落盘）；消息级 fork（OpenCode `DialogFork`：完整会话/用户消息倒序选择、beforeIndex 分叉并恢复提问与附件到输入框、消息操作「从此消息分叉」）。详见 `Doc/upstream-alignment-2026-12.md` 第五之七节。
- [x] **2026-12 上游对齐 · Batch 10（源码复刻）**：多问题提问工作流（`ask_user` 支持 OpenCode `questions` 数组/Codex `request_user_input`：header、选项 label/description、单选多选、逐题进度与自定义答案、`answers` 矩阵与 OpenCode 同款回传格式；旧单题参数/回调/文案兼容；TUI `←→` 切题保留草稿、Web 多问题卡片、mini/Console 逐题菜单、Server `/ask` answers 与 `ServerSession` 转发）；多决策审批（`ApprovalResponse` 新增 `allow+remember`，TUI `[y]/[a]/[n]/[d]` 拒绝说明输入与 `approvalPanelRows`、Web 审批卡「本会话记住/拒绝并说明」、Server `/approval` remember 会话记忆与 `approval.resolved`、`ServerClient` 转发；mini 既有 once/session/deny/feedback 对齐）。详见 `Doc/upstream-alignment-2026-12.md` 第五之八节。
- [x] **2026-12 上游对齐 · Batch 11（源码复刻）**：托管 worktree（`src/agent/worktree.ts` 创建/列举/解析/脏保护强删/失败回滚，`.omni/worktrees/<name>` + `omni/<name>` 分支；TUI `/worktree` list/new/use/remove [--force]；Web `/api/worktrees` GET/POST/switch/remove + 工作区菜单/`/worktrees` 模态框列表/新建并切换/切换/删除确认）；通知分类/未读（TUI `TuiNotification` 6 分类、分类 toast 图标、审批/提问/失败/子代理/完成接入、`/notifications` 过滤/已读/清空；Web 通知中心 localStorage 持久化、铃铛未读徽标、会话行分类标记、事件接入、分类过滤、点击跳转已读、全部已读、清除已读）。详见 `Doc/upstream-alignment-2026-12.md` 第五之九节。
- [x] **2026-12 上游对齐 · Batch 12（源码复刻）**：可执行插件（`plugin.json` `commands`/`executable` 动态 import JS/MJS/CJS，setup 或导出 commands/hooks/tools，坏插件隔离；main.ts 合并 hooks/tools）；自定义命令（`src/agent/custom-commands.ts` Markdown frontmatter/全局/项目/插件目录/可执行插件/配置 `commands`/旧 `command` 优先级，`$ARGUMENTS`/`$1..$N`/最后占位吞余参/无占位追加/模板原文 !`shell` 且未信任禁用；TUI `runCommand` 返回 `{prompt}`、Web `/api/commands`+`/api/command` prompt 与补全目录、mini/console 本地与远程 `lastCommandPrompt` 发送）；Automations（`src/agent/automations.ts` at/every/5 段 cron/expires/timeout/outcome，`$XDG_CONFIG_HOME/omni/automations.json`；Web `/api/automations` CRUD/pause/resume/run/delete + 2s 调度器 prompt 入会话/inbox 或 shell 捕获输出 + `automations.updated`；TUI `/automations`、Web `/automations` 模态框）；Web 时间线 Open/Find/ReadLink 页面级 DOM 行（`web_fetch` wip ReadLink→done Open 页面链接，`search_code` Find 关键词 chips，实时+历史，CSS shimmer/chips）。详见 `Doc/upstream-alignment-2026-12.md` 第五之十节。
- [x] **2026-12 上游对齐 · Batch 13（源码复刻）**：Automations 时区/补跑对齐（`isValidTimeZone`/`zonedWallToMs`，`parseWhenMs`/`nextCronMs` 支持 IANA tz，非法 tz 拒绝；`every` 按旧 due 相位推进并跳过错过槽位，计划触发 >1 分钟记 late、手动 run 不标 late，持久化重载后单次补跑；`src/agent/automations.test.ts` 5）；DeepSeek deep_search/image_search 时间线（`web_search deep=true` / 显式工具名 / args.kind → `searchKindFor`，深搜/图片文案「搜索到 N 个网页/未搜索到合适内容/联网搜索暂不可用/图像搜索中...」，实时+历史 kind 注册，`timeline.deepSearching` 对齐 deepSearchSearching，`probe-web-ui.cjs` 76 checks）；mini 自定义命令真 PTY（`scripts/feature-tests/mini-custom-command-pty.py` + mock `echoUser` + `mini.ts` 7 断言用例：config 模板/项目 Markdown shell 插值/可执行插件 handler）。详见 `Doc/upstream-alignment-2026-12.md` 第五之十一节。
- [x] **2026-12 上游对齐 · Batch 14（源码复刻）**：Web 会话级 cwd/worktree 独立绑定（`RunOptions.cwd` / `ToolContext.cwd` 贯通 loop·context·main·sandbox·review·delegate·thinking；`WebSession.cwd` / `SessionConfig.cwd` 持久化 `meta.project`，`runtimeFor` 配置会话按会话 cwd prepareRun/attachRuntime、无配置会话按 cwd 缓存 `workspaceBaseRuntime` 并覆盖 `context.cwd`/独立 Safety；`bindSessionWorkspace` 清旧 `stripContextScaffold` 记忆/预载/repo map 脚手架；检查点/runShell/buildStatus/slash 命令/fork/export/commands/files 使用会话 cwd；`POST /api/sessions/:id/workspace` + `POST /api/worktrees/switch {sessionId}` + `session.workspace` SSE + Web worktree 模态会话级绑定；共享 Server `OMNI_INTERNAL_WORKER` 保留工作区根及子目录隔离；`probe:web` P1–P4 真实临时 git/worktree 三会话并发验证）。详见 `Doc/upstream-alignment-2026-12.md` 第五之十二节。
- [x] **2026-12 上游对齐 · Batch 15（源码复刻）**：通知服务端存储与跨客户端同步（`src/web/state.ts` 内存权威列表上限 80 + `pushWebNotificationRecord` 按 key 幂等 / `markWebNotificationsRead`（id/key/refId/sessionId/all）/ `clearReadWebNotifications`；`emitEvent` 事件钩子自动生成 done/error/permission/question/subagent 通知，resolve 自动按 refId 标读并广播 SSE `notifications.updated`；`GET/POST /api/notifications`、`POST /api/notifications/read`、`POST /api/notifications/clear-read`；Web SSE/轮询 `_seq`、订阅 `notifications.updated` 合并服务端列表与本地 localStorage 遗留状态、`pushWebNotification` 双写队列化与 key 去重、已读/清除同步服务端；`probe:web` Q1–Q3、`probe-web-ui.cjs` 77 checks、`state.test.ts` 单测）。详见 `Doc/upstream-alignment-2026-12.md` 第五之十三节。
- [x] **2026-12 上游对齐 · Batch 16（源码复刻）**：Automations 独立守护进程/本地 TUI 后台调度/event·code action（`src/agent/automations.ts` event trigger、vm 沙箱 code action `{state?,done?,send?}`、`emitAutomationEvent` lastEventId 幂等、跨进程 `automations.json.lock`、`startAutomationScheduler`、inbox prompt helper；`omni automations list/run/pause/resume/delete/emit/daemon` 与 `--web` 投递；`src/tui/local-automations.ts` + interactive 本地 2s 调度空闲注入 `waitForSubmit` onInjectReady/繁忙持久入队/跨会话 inbox；TUI `/automations add ... event|code`/`emit`、Web `/automations` modal event/Code、`POST /api/automations/events`；新增 `scripts/probe-automations-daemon.ts`、扩展 automations/state 单测、TUI 探针与 `probe:web` O3）。详见 `Doc/upstream-alignment-2026-12.md` 第五之十四节。
- [x] **2026-12 上游对齐 · Batch 17（源码复刻）**：DeepSeek `server_tool_use` 事件流桥接（`src/agent/anthropic.ts` protocol=anthropic `/anthropic/v1/messages` 请求/SSE 状态机与六类服务端工具映射：search/deep_search/image_search/deep_image_search → 搜索类、open_page → web_open、find_in_page → web_find、read_link → web_read_link；assistant.serverTools 持久化与 read_link 签名历史回传；loop 请求/流消费/工具事件桥接；Web 时间线实时+历史回放起 OpenRow/FindRow/ReadLinkRow/SearchRow）；Web 跨工作区会话选择不再切全局 workspace（`state.draftCwd` + 新建 POST cwd + `refreshStatus(sessionId)`）；worktree 绑定会话删除保护（409 + boundSessions，force 也拒绝）；通知持久化/跨 worker/系统通知（`$XDG_CONFIG_HOME/omni/notifications.json` 锁文件原子落盘、跨进程轮询 SSE sync、worker 命名空间事件 key、浏览器 Notification API 设置开关/后台弹出/点击标读/权限回退）。详见 `Doc/upstream-alignment-2026-12.md` 第五之十五节。
- [x] **2026-12 上游对齐 · Batch 18（源码复刻）**：DeepSeek 兼容补齐（anthropic 流内 `[citation:N]` 角标插在块尾空白前 + 未知 URL 追加编号 + 同块去重，Web 实时/历史渲染可点击 `.citation-badge` 并标题预览、代码内标记不替换、回传模型前剥离；`message_delta.title` 经 `RunOptions.onSuggestedTitle` 写入首轮空标题会话/持久化/广播；anthropic 子代理（delegate/resume 透传 endpoint+protocol）与跨协议 fallback 回退链）；Automations 补齐（MCP `notifications/*` 自动订阅 → event trigger（Web/TUI 本地）；code action 静态 `tools.<name>()` 扫描授权 + 只读三工具 read_file/list_directory/search_code 限定 automation.directory + 动态/未知/fetch/Bun 拒绝；CRUD 共用跨进程锁）；终端/系统通知（`attention` 配置 + TUI OpenTUI focus/blur 跟踪 + done/permission/question/error 触发 OSC9/OSC777/BEL/tmux DCS；Web Badging API 任务栏未读徽标）；新增真实 Chrome headless 探针 `npm run probe:web:browser`（系统 Chrome 159 + CDP 实测真实页面渲染/发送/回答/引用角标）。详见 `Doc/upstream-alignment-2026-12.md` 第五之十六节。
- [x] **2026-12 上游对齐 · Batch 19（源码复刻）**：MCP Events（SEP-3415）扩展与 daemon 订阅（`mcp.ts` 声明 `io.modelcontextprotocol/events`，`events/list` 分页 + `events/poll` 游标；`src/agent/mcp-events.ts` `createMcpEventPoller` 3s 轮询 active event 自动化；Web/TUI 本地/daemon 接入，daemon 连接受信任目录 mcpServers 并桥接 push/poll，`--once` 先 poll 再 tick；`notifications/events/event` → `event=name,args=data,id=eventId,timestamp`；mock-mcp 扩展 + `probe-automations-daemon` MCP 轮询用例）；mini/console 终端通知与焦点跟踪（`terminal-notify.ts` DECSET 1004 `installTerminalFocusReporter` 吞焦点键、`emitAttention`；`cli/interactive.ts` 注入 attention/focus/done，ConsoleOutput 与 MiniOutput 错误/审批/提问触发）；Electron 原生任务栏徽标与通知提示音（`applyBadge` 合并 `app.setBadgeCount`/`setOverlayIcon` 与托盘待处理数，受信 IPC `omni:set-badge`、pet-chat set-badge；`sound` 设置 + desktop-sound 开关 + Notification `silent: !sound`）。详见 `Doc/upstream-alignment-2026-12.md` 第五之十七节。
- [x] **2026-12 上游对齐 · Batch 20（源码复刻）**：Code Mode 代码动作升级（新增 `write_file`/`edit_file` 静态授权工具并限定 `automation.directory`；Node ≥22 优先 `spawnSync --permission --allow-fs-read=<dir> [--allow-fs-write=<dir>]` 独立子进程 + stdin JSON 输入 + 子进程 vm + 上下文内 console；低版本/Electron/bun 回退加固 vm（JSON 输入/无宿主对象泄漏/`codeGeneration strings:false`）；防 `input.constructor.constructor` 逃逸与路径逃逸）；MCP Events 补齐（`events/stream` 长连接推送：stdio 订阅按 `_meta.subscriptionId` 路由、HTTP POST SSE 流；push+poll 优先 push、仅 poll 走轮询；游标持久化 `<automations.json>.mcp-events.json` 原子 rename；`x-mcp-header` → `Mcp-Param-*` base64/plain 镜像；JSON Schema 子集校验 args/payload 失败丢弃/拒绝）；`mock-mcp` 新增 `job.push`/`job.header` 与 `events/stream`，daemon 探针新增 push 长连接触发用例。详见 `Doc/upstream-alignment-2026-12.md` 第五之十八节。
- [x] **2026-12 上游对齐 · Batch 21（源码复刻）**：MCP Events 健壮性补齐（`openEventStream` 心跳看门狗：active/heartbeat/event 刷新 lastHeard，缺省 30s×3 静默超时标记 error 并 abort 重连；`maxAgeMs` 重放窗口在 `events/poll`/`events/stream` 游标续拉时默认 1h、poller `replayLimitMs` 可配；游标文件 `<automations.json>.mcp-events.json` 加跨进程锁 `.lock` + 读合并写；`notifications/events/list_changed` → `getEventListVersion` → poller 事件类型缓存（30s TTL + 版本失效）重新 `events/list`）；Code Mode 静态扫描正则字面量感知（`/tools\.read_file\(/` 不误判，动态/属性调用仍拒）。mock-mcp 新增 `job.silent`（heartbeatMs 50 静默流）；单测新增心跳看门狗真实 stdio 进程用例、list_changed 缓存失效、游标 maxAgeMs/锁释放。详见 `Doc/upstream-alignment-2026-12.md` 第五之十九节。
- [x] **2026-12 上游对齐 · Batch 22（源码复刻）**：MCP poll `hasMore`/`truncated` 分批立即续拉（游标 c1→c2 不等待 3s 间隔、每批落盘游标、最多 20 批，`maxAgeMs` 仅在带持久化游标的首个请求附带）；`events/stream` 心跳续订验证（mock-mcp `job.heartbeat` 每 25ms heartbeat 刷新看门狗不超时 + `job.replay` 分批回放）；Code Mode 词法扫描器升级（`tokenizeJsForTools` 识别注释/字符串/正则/模板 `${}` 递归表达式、拒绝 `\uXXXX` 转义标识符绕过、`tools /*c*/ . read_file (` 允许、动态属性/`.call` 拒绝；创建/更新时 `vm.Script` 语法校验；模板表达式内静态工具授权并真实执行）。详见 `Doc/upstream-alignment-2026-12.md` 第五之二十节。
- [x] **2026-12 上游对齐 · Batch 23（源码复刻）**：Attention 提示音对齐 OpenCode（`attention.sound`/`volume`/`sounds` 配置与 schema/example；`createTerminalAttention` 事件音效映射 done/permission/question/error/subagent_done，单事件 `notification:false` 与 `sound:{name,when}` 覆盖，自定义音频文件走系统播放器、缺省 BEL，结果扩展 `ok/notification/sound/skipped`；单测 2 新增）；Anthropic 引用 prepass 对齐 DeepSeek `view.ts`（按 `server_tool_use` 配对结果登记来源：搜索结果全登记、fetch 仅配对 use.kind=deep_search，结果块缺 kind 仍正确；Web 端 `web_open` 不登记引用编号）；MCP Events 镜像头不匹配（-32020）自动重新 `events/list` 并重试 poll/stream（`McpProtocolError` 保留 JSON-RPC code、`listEvents` 重建 knownEvents），`active{ cursor,truncated }` 回调与逐事件游标检查点（处理事件后再落盘、批次尾 heartbeat 检查点），mock-mcp 新增 `job.mismatch`/`job.mismatchpush`；Code Mode 扫描拒绝 `import`/`require` tools（含字符串转义解码）与动态模块名。详见 `Doc/upstream-alignment-2026-12.md` 第五之二十一节。
- [x] **2026-12 上游对齐 · Batch 24（源码复刻）**：Code Mode 静态扫描升级为 acorn 完整 JS AST（新增 `src/agent/code-mode-scan.ts`，对齐 OpenCode `codemode/src/codemode/scan.ts`：静态点链/字符串下标/嵌套调用首见顺序、作用域遮蔽（函数/块/循环/switch/static block）、globals/modules 跟踪、转义标识符拒绝、可选链/动态下标/别名拒绝、16 条扫描缓存）；隔离执行扩展到 Node ≥20（20/21 用 `--experimental-permission`，≥22 `--permission`，失败仍回退 vm）；Attention 内置六类提示音资源包（纯代码合成 WAV 落盘缓存、缺失自定义文件回退内置、不可用回退 BEL）；MCP poll 按 `max(3000, nextPollMs)` 调度（可注入时钟）+ stream 指数退避 1s→30s ±20%、seen eventId 最近 100 去重与 4096 游标上限保护（poll/stream 超大游标拒绝/忽略）；Anthropic/Web 引用来源单一 prepass 注册表（`collectServerCitationSources` 历史先预登记 + live deep_search 抓取登记；`mapServerToolUseToOmni` 透传 kind）。详见 `Doc/upstream-alignment-2026-12.md` 第五之二十二节。
- [x] **2026-12 上游对齐 · Batch 25（源码复刻）**：Code Mode TypeScript 支持（新增 `sucrase@^3.35.1`，`compileCodeAction` 擦除 type/interface/泛型/`as` 断言等 TS 语法后做 AST 扫描与 async 包装执行，保留转义标识符检测；`validateAction`/同步/异步执行统一编译缓存）；Code Mode **MCP 工具桥**（`AutomationExecutor.codeMcpTools` + `createMcpCodeToolInvoker`/`listMcpCodeToolNames`；创建/更新时 `allowedMcpTools` 显式白名单（Web/TUI 自动传已发现工具名），运行期扫描 `allowMcpPattern` + 异步子进程 JSON 行协议 `runCodeInIsolatedChildAsync`（子进程 async vm 支持 `await`/TS；`tools.<server>_<tool>(args)` → 宿主 MCP 工具 → 结果回传）；Web/TUI/daemon 执行器全部接线；显式白名单/不可用工具返回错误文本）；同步路径仍只支持 5 个内置文件工具。详见 `Doc/upstream-alignment-2026-12.md` 第五之二十三节。
- [x] **2026-12 上游对齐 · Batch 26（源码复刻）**：Code Mode 权限与沙箱加固：`AutomationCodeAction.permissions` 显式授权 `webfetch`/`execute`（`fetch` 需 `webfetch`，`tools.run_command` 需 `execute`；未知权限创建拒绝；`run_command` 入内置工具目录）；Node 权限模型按 `webfetch` 追加 `--allow-net`（Node 26 网络限制），子进程安全 fetch 包装（JSON 回调，无宿主对象/15s/1MB/http(s)）；`run_command` 宿主桥（cwd=automation.directory、超时/1MB/输出截断）；vm 工具宿主函数逃逸加固（子进程与回退 vm 均以 vm 领域闭包包装同步/异步工具与 fetch，防 `tools.x.constructor('return process')`，测试覆盖）；MCP code 工具桥接入无人值守 Safety 闸门（新增 `src/safety/automation.ts` `createAutomationToolGate`：配置 permission/auditLog/dangerousPatterns + per-tool approvalMode，需审批的调用默认拒绝并说明；Web/TUI/daemon 配置接线；`createMcpCodeToolInvoker` 支持 gate → `已拦截：…`）。详见 `Doc/upstream-alignment-2026-12.md` 第五之二十四节。
- [x] **2026-12 上游对齐 · Batch 27（源码复刻）**：Code Mode `webfetch`/`execute` 纳入无人值守 Safety 闸门（`AutomationExecutor.codeToolGate`/`codeApproval`；默认 safe 档位、Web/TUI/daemon 共用 config gate；`web_fetch` 伪工具与 `run_command` 实际参数均过 policy 危险规则/审批/审计，summary=`$ command`；审批默认拒绝、可注入 custom requestApproval；新增 `safety/automation.test.ts` 审计/审批测试）；Anthropic/Web 引用单一注册表闭环（`Output.onCitation` → Web `citation` SSE 早于 citation 标记登记；`assistantMsg.citations` 持久化并从模型请求剥离；`web/timeline.js collectServerCitationSources(blocks, citations)` prepass 追加仅 citation URL；移除客户端 `web_search`/`web_fetch` 对引用编号的登记；mock-server 新增 cite-only URL → probe-web R2/R4 断言 `[citation:1][citation:5]`、SSE citation 事件、citations 持久化与第二轮剥离；probe-ui 历史 prepass 第 3 角标）；MCP poll 每批结束显式 `onHeartbeat` 检查点（含 payload 过滤全部事件仍落盘 cursor，测试覆盖）。详见 `Doc/upstream-alignment-2026-12.md` 第五之二十五节。
- [x] **2026-12 上游对齐 · Batch 28（源码复刻）**：Code Mode 审批接入交互 UI（`AutomationExecutor.codeGateConfig` + `codeApproval(req, record)`；Web 经 `pendingRegistry.addApproval(record.sessionId || automation:<id>)` 推送审批卡（一次允许/本会话记住/拒绝并说明，会话记忆免重复审批）；TUI `LocalAutomationDeps.requestApproval` 接 `TuiOutput.requestApproval` 审批卡；MCP invoker 支持按次 gate 覆盖；`probe:web` 新增 O5 端到端断言一次/拒绝说明/记住免审批）；MCP 事件缺口提示接入 Web/TUI/daemon（`onActive.source` poll/push；Web `announceMcpGap` 通知中心 info + SSE `mcp.gap` + Web UI toast/时间线警示；TUI `onGap` 通知中心/toast/warn 时间线；daemon `console.warn`；`probe-web-ui` 82 checks 与 daemon probe job.replay 缺口日志断言）。详见 `Doc/upstream-alignment-2026-12.md` 第五之二十六节。
- [x] **2026-12 上游对齐 · Batch 29（源码复刻）**：真实 Chrome headless 探针扩展（`scripts/probe-web-browser.mjs`：`mcp.gap` SSE → 真实 DOM toast + 时间线 meta；真实审批卡点击一次允许 / 拒绝并说明 / 本会话记住，第 4 次无卡片直接执行，page/console errors 空）；Code Mode TypeScript 边界用例（对齐 OpenCode psychoscript“仅擦除类型语法不类型检查”：类型不匹配仍可执行、enum 展开、`import type` 擦除、`satisfies` 擦除；装饰器不被擦除 → 创建期 vm 语法错误拒绝）。详见 `Doc/upstream-alignment-2026-12.md` 第五之二十七节。
- [x] **2026-12 上游对齐 · Batch 30（源码复刻）**：Web 审批超时（`pendingRegistry.addApproval` 支持 `timeoutMs`：超时删除 pending、resolve `{allow:false,feedback:'审批等待超时…'}` 并广播 `approval.resolved{timeout:true}`；及时 resolve/cancel 清理定时器；Web automation `codeApproval` 默认 120s、`OMNI_AUTOMATION_APPROVAL_TIMEOUT_MS` 可覆盖；`state.test.ts` 7）；mini/console 本地自动化调度与 MCP 缺口提示（`cli/interactive.ts` 本地模式且存在 active 自动化时启动 `createLocalAutomationScheduler`：`rl.write` 空闲注入 / miniBuffer 排队 / console 待发刷新、runtime permission gate、`out.requestApproval` 审批、`onRun` 输出、`onGap` 黄色警示 + attention、`onMcpNotify` 转发、退出 stop；现有 mini 功能测试通过）。详见 `Doc/upstream-alignment-2026-12.md` 第五之二十八节。
- [ ] 进阶：SWE-bench 评测、Windows 原生沙箱（AppContainer 需原生模块）

## 文档地图

| 文档 | 内容 |
|---|---|
| `Doc/evolution-log.md` | 全部迭代记录（第一次 ~ 第二百四十七次，按时间倒序） |
| `Doc/tui-architecture.md` | TUI 渲染实现细节（OpenTUI 踩坑/布局预算/交互设计） |
| `Doc/roadmap.md` | 路线图全量条目 |
| `Doc/release-guide.md` | 构建与发布完整流程（CI/npm/关键坑） |
| `Doc/TODO.md` | 可做事项 backlog + 1.0 调研与规划（合并版：当前待办 / 调研・差距矩阵 / 1.0 TODO / 发布工程 / 不做清单 / 领先项） |
| `Doc/Usage-Guide.md` · `Doc/使用指导.md` | 用户手册（英 / 中） |
| `Doc/Headless-Protocol.md` | Headless 协议冻结说明 |
| `Doc/research-terminal-agents-2026.md` | 全市场 Agent Harness 调研原始报告 |
| `Doc/upstream-alignment-2026-12.md` | 2026-12 Codex 0.177.4 / OpenCode 2.5.1 上游对齐审计、差距矩阵、批次记录与验证边界 |
| `README.md` · `README.zh-CN.md` | 项目总览 / 快速开始 |
| `config.schema.json` · `schemas/` | 配置 JSON Schema / 协议冻结 Schema |
| `Doc/agents-reference.md` | 详细架构参考（完整 `src/`/`scripts/` 文件树 / TUI 实现要点 / 工具与斜杠命令全表） |
| `Doc/specs/` | 功能规格历史文档（从仓库根目录迁入，见 `Doc/specs/README.md`） |

- TUI 空会话首页使用 `src/tui/omni-mark.ts` 的 Braille 点阵编织 O 标识，点击图标随机执行圆心正反转、X/Y/斜轴翻转、翻滚或螺旋旋转，避免连续重复；开始对话后隐藏。

- 品牌标识跨端共用 `src/tui/omni-mark.ts`：TUI/Web/Electron 可旋转图标随亮暗主题显示纯黑/纯白，Web/Electron 首页支持点击随机旋转，mini 首次启动居中静态展示。`npm run icons:generate` 更新 Web PNG 与 Electron PNG/ICO/ICNS；`npm run web:sync` 同步浏览器动画脚本及内嵌资源。

- TUI 模型选择使用专用 sheet：中性色标题与模型计数、整行蓝底白字选中、右侧当前模型标记，长列表窗口滚动且与输入区留一行间隔。共享 Server 与 `--local` 共用菜单渲染，确认后才发送服务端切换，Esc 取消不发送命令；`bun run scripts/probe-tui-model-menu.ts` 验证主题、分组当前项、窄窗口、缩放与鼠标/键盘确认取消。

- TUI 菜单/联想/提问按实际面板的横向范围命中，长提问窗口保留自定义与确认行，命中坐标取已布局的文本细胞；模态按键不进入主草稿，自定义删除保持 Unicode 完整。共享状态统一同步 provider/variant/思考展示/工作区等字段；`bun run scripts/probe-tui-interactions.ts` 验证实际渲染和事件。

- TUI `Ctrl+P` 打开从 `TUI_COMMANDS` 单一事实源派生的全局命令面板：名称/别名/中英描述模糊搜索、分组徽标与窗口滚动，面板打开时全部按键消费；Esc/再次 `Ctrl+P` 关闭并保留原草稿与焦点，Enter/鼠标确认后先清面板再走同一 `runCommand`（共享 Server 转发、运行中延迟命令排队、`/exit` 信号）。复用 `menuOverlay` 与主题；`modalBlocking`、`menuRowMapKind`、鼠标优先级与旧 cell 清理防止与联想/菜单/审批/提问叠层。`bun run scripts/probe-tui-palette.ts` 与快照场景 52 验证。

- TUI `/copy` 本地命令复用 `src/agent/copy-targets.ts`：`/copy` 多目标时打开 `TuiMenu` 选择整条回复/代码块/引用（含语言与字符数），Esc 不触碰剪贴板；支持 `/copy all|list|code [N]|quote [N]` 与 `Ctrl+X y`；共享 Server 模式仍在终端本机复制。补齐 `/pwd`、`/warnings`、`/rollout`、`/recap`（只读输出、共享转发）、`/stop`（本机取消 / 远端转发），全部自动进入 Ctrl+P 面板；`bun run scripts/probe-tui-copy.ts` 与快照场景 53 验证。

- 终端审批/提问共用单一输入权。共享 Server 为每个请求传独立 `AbortSignal`，其它端已回答、任务结束、重连发现请求失效或切会话时撤下对应面板，迟到答案不得提交到新会话；mini/console 临时问答独占按键，结束后恢复原草稿、raw 模式与 stdin，不保留会误吞后续相同消息的旧答案记录。TUI 下一条交互延后到当前按键广播结束，历史回放收尾不取消 pending 交互。取消不改变审批权限边界；真 PTY 回归见 `mini-interaction-cancel-pty.py`、`console-interactions-pty.py`。

- 桌面 bot 支持显式导入剪贴板文字/图片与截图选区，复用 Web 附件预览和消息协议；普通快捷键唤起不读取剪贴板。切换工作区时保留未发送的草稿和附件，用户确认发送后才进入模型请求。桌面采集 IPC 继续校验受信 workspace 页面。

- 结构化记忆可记录来源及工作区文件/依赖版本基线；读取、搜索和上下文注入时检查变化并标为待复核。文件未变化仅代表基线一致，不证明记忆内容正确；更新基线须显式确认，历史记忆保持兼容。

- mini 底部输入区由 `src/cli/mini-composer.ts` 装饰原生 readline：自动检测终端亮暗背景的输入块（未知背景沿用终端默认色），文本上下各一行留白；启动时输入区位于窗口底部，下方展示实时模型/思考级别/窗口/剩余上下文/运行状态与快捷键。提交后完整清除编辑区及留白，历史用户消息以灰底块展示，文本上下各一行同色留白，保留每轮统计。请求前上下文比例使用估算并标 `~`，请求后读取实际 prompt usage；窗口 resize 由 readline 单独驱动刷新，回退行数使用新宽度；readline 清屏使用终端默认背景，灰底只施加于输入文本与留白。修改须通过 PTY 验证编辑、联想、流中输入保留与窗口换行。

- mini `/` 菜单由 composer 在输入块上方绘制两列命令/说明，蓝底选中，↑↓ 导航、Tab 回填、Enter 执行、Esc 关闭；`/model`、`/variants`、`/permission` 等二级菜单在页底输入区内联展开，输入块与面板共用 `src/cli/mini-viewport.ts` 定位；打开、导航、过滤和 resize 均贴底，面板期间暂停主 readline 绘制；复用主题自适应标题面板与蓝底选择器；审批、单选/多选提问及回滚/删除确认共用此样式（多选用空格勾选），不切备用屏跳至顶部；数据来自 Omni 配置。输入区每次显示均由 composer 统一定位页底，覆盖普通对话、准备阶段、流式输出、工具、结束/取消及 slash 命令，正文保留独立输出锚点；命令输入和菜单均为临时区域，Esc 取消不写入任何记录，模型/思考级别/权限确认只追加一行圆点结果；启动与菜单收起禁止用真实空行撑高历史。

- mini `@` 面板滚动覆盖候选函数返回的完整列表，不另截成 15 条；状态文字随亮暗背景取色，未知背景用终端默认前景。`scripts/feature-tests/mini-mention-pty.py` 验证窄窗口、候选滚动、取消草稿与主题文字。

- mini 运行中 Tab / Enter 将普通文本加入显式 queue，Cmd+Enter（macOS）/ Ctrl+Enter 发送同轮 steer；`src/cli/mini-input.ts` 管理 FIFO 与增强键盘解码。待发送列表在输入区上方显示，空输入 ↑ 编辑最后一条 queue，实际发送以 `[Queue]` / `[Steer]` 写入对话流；`/` 与 `@` 的 Tab 补全保留。修改须通过 `mini-follow-up-pty.py` 验证流式/工具阶段、连续 steer、取消与键盘释放事件。

- mini Ctrl+T 展开/收起原对话中的完整工具单元格（`src/cli/mini-expand.ts`），不打印轨迹账本。工具最终原文通过可选 `Output.onToolOutput` 提供，命令流式输出和并行调用按 toolSeq 保存；默认前 3 行与 `+N lines (ctrl+t to expand)`，展开可 ↑↓/PgUp/PgDn 滚动，Ctrl+T/Esc 收起恢复历史与草稿，键入直接回到编辑。审批/提问优先收起展开视图。1049 切屏与 ESC 7 共用 DECSC 保存槽，展开前必须先撤下输入块、回到正文锚点，收起后再恢复输入，不能从页底光标直接切屏。修改须通过 `mini-expand-pty.py` 验证展开、收起、后台流式/工具与弹窗往返。

- mini 轮内刷新把清除输入、更新正文、恢复输入合成同步显示帧（stdout cork + DEC 2026）；同一流式增量的 clear/commit/update 共用最外层帧，禁止暴露空白输入区的中间状态。

- mini 思考显示蓝色圆点与 `Think` 标题，续行与思考内容对齐，正式回答继续使用 `•`；统计行与输入块之间保留一行外部留白。思考流按当前终端可用列宽即时提交完整行，不等待模型换行或思考结束；缩放后重排未完成行，live 清理按当前物理行数回退，结束时卸载 resize 监听。

- mini/console `/copy` 复用 `src/agent/copy-targets.ts`：TTY 多目标时用现有 `pickMenu` 选择整条回复/代码块/引用（Esc 不触碰剪贴板），支持 `/copy all|list|code [N]|quote [N]`，非 TTY 无参保持直接复制整条回复；新增 `/thinking [on|off]` 会话级显示开关，复用 `Output.thinking` 流式通道，不修改已输出历史、仍落盘思考文件。

- token 速率统一由 `src/output/token-rate.ts` 计算，采用 OpenCode 口径：输出（含思考）token / 每步请求开始至流结束的累计耗时，包含首 token 等待、排除工具执行；OpenAI completion/output tokens 已含思考，不重复加。流中估算标 `~`，请求口径记录带 `generation.basis=request`；旧历史按 durMs 重建，不复用纯生成分母。Web vendor 打包共享同一函数。

- 宠物设计与持续实施记录见 `Doc/specs/omni-pet.md`。`src/pet/state.ts` 从运行事件派生状态，`turn.step` 在关闭思考正文时仍驱动思考动作；并行工具与待处理交互分别配对，取消不冒充完成，已读操作带 revision 水位。Web/Electron 页面与独立桌面宠物共用 `web/pet.js` / `pet.css`：原创 SVG 小猫/小狗 + 主动导入 Codex v1/v2 PNG/WebP；默认发行不打包第三方形象。宠物由独立透明窗口显示，点击打开独立的专属对话/输出窗（`pet-chat-preload.cjs`，原 bot 快速窗口保持独立），任务点击定位原会话；macOS/Windows 支持按图形/alpha 命中穿透，Linux 保持窗口可点击。`/_omni/pet` 汇总各工作区，SSE 只发状态变化提示。`--local` 只向已有本机 broker 轻量广播（15 秒租约，不改变执行归属），`OMNI_PET=off` 关闭此广播。`npm run probe:pet` 验证跨工作区、审批/提问、重连快照、独立 CLI 与图像资源。

- 宠物第二轮体验：原创猫空闲注视、v2 第 9–10 行 16 向（正上起顺时针）、点击/拖动短暂回应；工作状态优先。完成庆祝约 2.2 秒后静置，待处理每 30 秒、失败每 60 秒短提醒；重复快照与任务往返不重播。桌面指针只在可见/空闲/允许动态时以 100ms 周期采样，经受信本机 IPC 发送变化坐标，不落盘/上传；隐藏、减少动态效果和销毁释放采样与动画。修改播放器须通过 `probe:pet-ui` 并检查实渲染。

- bot 输入态和展开态均在右上角提供独立“×”隐藏按钮，不随精简工具栏隐藏；按钮须位于拖动区域之上且 `no-drag`，只隐藏窗口，保留草稿和运行任务。完整窗口沿用原有窗口控件；Esc 先关闭浮层，再隐藏 bot。

- 模型/权限浮层统一挂在 body，按输入卡片与视口定位，避免新会话/滚动区裁切；快速窗口打开菜单时通过受信 `omni:bot-popover` IPC 临时借用空间，关闭/隐藏恢复原尺寸，不持久化菜单高度。剪贴板/截图在所有 GUI 输入区使用带 title/aria-label 的 SVG 图标按钮。内置宠物含 `omni` 小猫与 `omni-dog` 小狗，小狗复用状态、注视和互动；内置形象不可删除。

- Web/Electron 输入菜单的 Esc 只关闭当前浮层，下一次 Esc 才隐藏 bot/取消任务；关闭或离开 `@` 时废弃旧查询。输入框宽度变化自动重算草稿高度，设置失败时模型选择与滑条数值/填充/高亮共同回退，宠物对话跨工作区保持专属页面。`node scripts/probe-web-ui.cjs` 使用隔离 Electron DOM 验证这些交互。

- Web/Electron `Cmd+K` 升级统一“搜索一切”面板（保留 `#session-switch-modal`/`#sw-search`/`#sw-list`）：空查询保留最近会话并附推荐命令，非空统一检索会话、命令、设置与工作区文件（`/api/files` 140ms 防抖 + 请求序号/AbortController 防迟到覆盖）；搜索中 Enter 不误发，选中文件只在光标处插入 `@path ` 草稿，需参数命令预填 `/name `，无匹配 Enter 仍新建并发送。Web 补全/快捷键命令目录补齐已核对的 `/copy` `/pwd` `/stop` `/recap` 及后端命令；`node scripts/probe-web-ui.cjs` 46 项与 `scripts/probe-web.ts` F8–F11 验证。

- 宠物跨屏移动累计期望坐标，移动中不按单屏夹回；松手后才选目标屏工作区校正并持久化，避免 AppKit 边缘约束让小步移动卡住。专属对话窗按宠物位置在同屏左右避让，跨屏时跟随，拔屏/显示参数变化时重定位；坐标统一使用 Electron DIP。宠物对话页独立保存当前窗口的草稿/会话，关闭后任务继续，支持历史/新会话/模型权限/截图；原 bot 不被自动显示。Web 以 `petChat=1` 呈现专属样式与统一输入/输出，原生操作仅接受受信的专属窗口 sender。

- 默认宠物为 `omni-dog`（原创小狗），保留 `omni`（小猫）可选；空配置、失效选择、删除当前导入形象均回退小狗，显式小猫偏好继续兼容。

- 自定义命令与可执行插件（2026-12 Batch 12）：Markdown 命令来自 `~/.config/omni|opencode/command(s)` 与项目 `.omni|.opencode/command(s)`，可执行插件由 `plugin.json` `executable` 动态导出 commands/hooks/tools，配置 `commands`/旧 `command` 最后覆盖。模板只从原文识别 `` !`shell` `` 并执行（参数不可注入），未信任目录禁用 shell 插值；插件仅信任目录加载。`npm run probe:web` O1、`node scripts/probe-web-ui.cjs`、`scripts/probe-tui-custom-auto.ts` 与 `src/agent/custom-commands.test.ts` 覆盖。 `scripts/feature-tests/mini-custom-command-pty.py` 与 `mini.ts` 在真 PTY 下验证 config 模板、项目 Markdown `!` shell 插值与可执行插件 handler（`OMNI_LOCAL=1` 本地路径）。

- Automations（2026-12 Batch 12，OpenCode Automation 对等）：`src/agent/automations.ts` 持久化 `$XDG_CONFIG_HOME/omni/automations.json`，支持 `at`/`every`/5 段 `cron`、`expires`/`timeout`、`active/paused/done`、`fired/late/failed/expired`；Web/共享 Server 每 2 秒 tick（prompt 投递到目标会话，运行中入持久队列，缺会话记 failed；shell 在 directory 执行并截断输出），TUI/Web `/automations` 与 `/api/automations` 支持 CRUD/pause/resume/run/delete；本地 TUI 单进程无后台调度器。测试/探针：`src/agent/automations.test.ts`、`src/agent/custom-commands.test.ts`、`scripts/probe-tui-custom-auto.ts`、`probe:web` O2。 Batch 13 对齐上游 lifecycle：`parseWhenMs`/`nextCronMs` 支持 IANA 时区并拒绝非法 tz；`every` 保持相位跳过停机错过槽位（一次 late 补偿），手动 run 不标 late，持久化重载续跑。

- Web 时间线页面级行（2026-12 Batch 12，DeepSeek ReplyArea 对等）：`web/app.js` 的 `renderOpenBlock`/`renderFindBlock`/`renderReadLinkBlock` 接真实工具源：`web_fetch` wip=正在阅读链接（ReadLinkRow）→ done=浏览 1/N 个页面（OpenRow：最多 5 个链接 chips + 查看全部），`search_code`=查找关键词（FindRow chips `q (N)` / failed），实时与历史回放同口径并注册 `OmniTimeline` 的 `open`/`find`；`web_search` 保持 SearchRow。 Batch 13 补齐 deep_search/image_search：`web_search deep=true`、`deep_search`/`image_search`/`deep_image_search` 工具名或 `args.kind` 映射 `searchKindFor`，深搜「搜索到 N 个网页/未搜索到合适内容/联网搜索暂不可用」与图片「图像搜索中...」，`timeline.deepSearching` 对齐 deepSearchSearching。

- Web 会话级 cwd/worktree 绑定（2026-12 Batch 14）：每个 `WebSession` 有独立 `cwd`（新会话绑定当前/显式 cwd，恢复会话读 `meta.project`），`runtimeFor` 按会话 cwd 构建工具链/上下文记忆（`runOpts.cwd` + `context.cwd`），会话操作（检查点/斜杠命令/分叉/导出/worktree 绑定）不再依赖全局 `process.chdir`；`POST /api/sessions/:id/workspace` 与 `/api/worktrees/switch {sessionId}` 可改绑并持久化，广播 `session.workspace`；共享 Server 内部 worker 仍限制在工作区根及子目录（含 `.omni/worktrees`）。探针：`probe:web` P1–P4（真实临时 git/worktree、三会话并发 Marker/AGENTS.md 校验）、`probe-web-ui.cjs` worktree 面板会话级 POST、`src/agent/context.test.ts`。

- Web 通知服务端存储与跨客户端同步（2026-12 Batch 15）：服务端进程内存列表（上限 80）为权威，事件钩子在 `run.end(completed)`/`error`/`approval.request`/`ask.request`/`subagent.background` 自动生成通知，`approval.resolved`/`ask.resolved` 自动按 refId 标已读，所有变化广播 SSE `notifications.updated`；`GET/POST /api/notifications`、`POST /api/notifications/read`、`POST /api/notifications/clear-read`；Web 启动拉取服务端列表与 localStorage 合并（保留未同步遗留条目），SSE/轮询事件带 `_seq`，本地推送按 key 幂等双写服务端，已读/清除同步。探针：`probe:web` Q1–Q3、`probe-web-ui.cjs` 通知跨客户端同步用例、`src/web/state.test.ts`；边界：进程内存（重启清空服务端列表）、不跨共享 Server 不同工作区 worker、未接系统通知。

- Automations 守护/本地调度/event·code（2026-12 Batch 16）：`omni automations daemon --interval 2s [--web url] [--directory dir]` 独立守护进程；TUI 本地模式启动同款 2s 调度器（共享 Server 模式由服务端调度避免双发）；`automations.json.lock` 跨进程防重复 tick；event trigger 通过 `POST /api/automations/events` / `omni automations emit` / TUI `/automations emit` 注入并 `lastEventId` 幂等；code action 在 node:vm 沙箱执行（无 require/process/fetch，禁用字符串代码生成，可返回 state/done/send）；prompt 默认写目标会话 inbox 侧车，`--web` 时可 POST 到运行中的 Web 服务。探针：`scripts/probe-automations-daemon.ts`、`probe-tui-custom-auto.ts`、`probe:web` O3、`src/agent/automations.test.ts`。

- DeepSeek server_tool_use 桥接（2026-12 Batch 17）：`protocol: "anthropic"` 端点走 `/anthropic/v1/messages`（baseURL 支持根/`/anthropic`/`/anthropic/v1`/完整路径/`/v1` 根）；`buildAnthropicRequest` 合并 system、转换 tool_use/tool_result、声明 `deepseek_web_search`/`deepseek_read_url` + `safety_check.level=high`、thinking enabled/disabled、variant body/headers 与 `{sessionId}` 请求头占位；`consumeAnthropicStream` 完整解析 message_start/content_block_start·delta·stop/message_delta/message_stop/ping/error/[DONE]、citations、usage（input+cache_creation+cache_read）、客户端 tool_use input_json_delta 与服务端块；loop 把服务端块桥接为 tool.start/tool.result（seq 1_000_000+），结果映射 `detail.sources`（web_search_result / web_fetch_result）与错误（error_code）；`assistant.serverTools` 落盘（`stripNonStandardFields` 默认剥离、anthropic 请求保留），下一轮仅回传带 signature 的 read_link 调用与结果（历史搜索结果不回传）。Web：`OmniTimeline.serverToolsToHistory`/`serverResultSources` 历史回放 assistant.serverTools，`toolBlock`/`renderHistoryTool` 新增 `web_open`/`web_find`/`web_read_link` 行（web_read_link 仅进行态，完成后隐藏并移除 timeline 条目），`src/output/format.ts` 补工具预览。探针：`anthropic.test.ts` 8、`probe:web` R1–R5（mock `/anthropic/v1/messages` 全事件流 + 第二轮 read_link 历史回传）、`probe-web-ui.cjs` server_tool_use 桥接 UI 用例；边界：仅主循环支持 anthropic（子代理仍走 Chat/Responses）、未接 fallback 链、未内联渲染 `[citation:N]` 角标、message_delta.title 仅解析未写会话标题；mock SSE 验证，未真实 DeepSeek 后端/真实浏览器人工目检。
- Web 跨工作区会话与 worktree 删除保护（2026-12 Batch 17）：`web/app.js` 侧栏会话点击/`pickSession`/`openNotificationSession`/`selectSession` 直接按会话加载（不再调用全局 `switchWorkspace`），`refreshStatus(globalOnly)` 供 workspace 切换使用；跨工作区新建草稿用 `state.draftCwd`，`doSend` 创建会话 `POST /api/sessions {cwd}` 并回填 sidebar project，工作区分组 `＋` 在 workspacePrefix 模式保持全局切换、本地模式用 `newSession(project)`；`session.workspace` SSE 刷新当前会话 status；`activateWorktree` 绑定后刷新 status。`POST /api/worktrees/remove` 检查 live 会话 cwd 与持久化会话 `project`，有绑定会话即返回 409 `{error, boundSessions, dirty}`（即使 `force` 也拒绝），`probe:web` P5 覆盖。探针：`probe-web-ui.cjs` 跨工作区会话选择直接加载/status 按 sessionId/新建显式 cwd。
- 服务端通知持久化/跨 worker/系统通知（2026-12 Batch 17）：`src/web/state.ts` 通知落盘 `$XDG_CONFIG_HOME/omni/notifications.json`（`OMNI_NOTIFICATIONS_FILE` 覆盖，`OMNI_NOTIFICATIONS_DISABLE=1` 关闭），锁文件 + 读合并 + 临时文件原子 rename（PID stale 10s 清理、失败仅内存保留、解析损坏降级），`syncWebNotificationsFromDisk`/`startWebNotificationsFileSync`（1.5s unref 轮询，变化广播 SSE `notifications.updated {reason:'sync'}`）；`WEB_NOTIFICATION_NAMESPACE` 作为事件通知 key 命名空间（`event:<ns>:<seq>:<kind>`，客户端用 `/api/status.notifNamespace` 对齐），避免多 worker/重启事件序号碰撞；GET `/api/notifications` 先同步磁盘；`startWebService` 启动轮询并在 server close 停止。Web 设置「通用 → 系统通知」开关（localStorage `omni-web-system-notify`，首次开启 `Notification.requestPermission()`，拒绝/不支持回退），后台（`document.hidden` 或失焦）且已授权时弹出系统通知（标题会话名、正文、`tag=key`、silent，点击聚焦/打开会话/标读），`systemNotifiedKeys` 去重、首次服务端同步静默不弹旧未读、跨客户端/跨 worker 新通知经 merge 弹出。探针：`state.test.ts` 落盘/重启/磁盘合并/损坏降级、`probe:web` Q4（XDG 文件 + 外部 worker 写入 SSE sync + 已读落盘）、`probe:bot` 跨工作区通知 4 项（B 读 A 完成、A 新回合 B SSE sync、B 标读落盘、A 读已读）、`probe-web-ui.cjs` 系统通知 1 项。
- Anthropic 协议补齐（2026-12 Batch 18）：`src/agent/anthropic.ts` 文本块缓冲尾部空白，`content_block_stop` 按来源登记（search results / deep_search fetch，引用 URL 未知追加）生成 `[citation:N]` 插在空白之前（同块引用去重）；`chatMessagesToAnthropic` 回传模型前剥离角标；`RunOptions.onSuggestedTitle` 由 loop 调用（`message_delta.title`），Web `applySuggestedTitle` 仅在空标题会话落盘 `meta.title` 并广播 `title`；子代理 `SubagentOptions.endpoint/protocol` + `consumeAnthropicStream`（serverTools=false 保持子代理工具白名单），delegate/resume 从 `runOpts.models` 解析端点并透传；主循环 fallback 允许跨协议（Chat→anthropic/反向），按备用端点 protocol 构建请求。Web 正文 `[citation:N]` 由 `decorateCitationMarkers` 换 `.citation-badge`（role=link、title=来源+URL、点击 `window.open(_blank, noopener,noreferrer)`、找不到来源移除、code/pre 不替换）；`replyTimelineArea.registerSources` 汇总工具结果/历史 serverTools 来源；CSS `.citation-badge`。探针：`anthropic.test.ts` 10、`probe:web` R2/R4/R5 扩展 + R6 跨协议 fallback + R7 anthropic 客户端 tool_use + delegate 子代理三轮、`probe-web-ui.cjs` citation 用例。
- Automations 补齐（2026-12 Batch 18）：`handleMcpAutomationNotification`/`automationEventFromMcpNotification`（server=连接名，event=notifications/<method>，args=params，id/timestamp 取 params 顶层可选）；`createMcpHandlers({onNotify})` → `main.ts` attachRuntime 闭包读 `runOpts.onMcpNotify`；Web `startWebService` 设置 `onMcpNotify` 调 `handleMcpAutomationNotification` 并广播 `automations.updated`（workspace/configured runtime 同步传递）；TUI 本地调度器返回 `emitMcpNotification`，interactive 设置 `runOpts.onMcpNotify`；`mock-mcp.mjs` ping 后推送 `notifications/message`，`probe:web` O4 验证自动触发。code action：`scanCodeToolPaths` 去注释/字符串后仅允许静态 `tools.<name>(...)`，拒绝动态/未知/fetch/Bun；`runCodeAutomationAction` 在 vm 沙箱注入冻结只读 `tools`（read_file/list_directory/search_code，root=record.directory，realpath 防符号链接逃逸、read_file 256KB 截断、search_code 跳过 node_modules/.git/.omni/dist 限 50 条、非法正则返回错误文本）；`create/update/pause/resume/delete` 共用 `withSyncAutomationLock`（sync Atomics.wait 1s 超时）。单测 `automations.test.ts` 8。
- 终端/系统通知（2026-12 Batch 18）：`src/output/terminal-notify.ts`（Codex OSC9/OSC777/BEL + OpenCode attention 对等）：`resolveTerminalNotificationMethod(auto)` 检测 TERM_PROGRAM/TERM（iTerm/WezTerm/Ghostty/Kitty/Warp→osc9 否则 bel）；`formatTerminalNotification` 控制字符清洗、OSC777 分号→全角、UTF-8 上限截断（Ghostty OSC9 255B）、tmux DCS passthrough（ESC 双写）；`createTerminalAttention`（默认 notifications=false；condition unfocused 默认/always）。TUI：`TuiSession.onFocusChange` 接 OpenTUI renderer focus/blur；interactive 维护 `terminalFocused` 并注入 `out.onAttention`；`TuiOutput` 在 done/permission/question/error 调用；`config.attention` 解析 + schema/example。Web：`renderNotificationBadge` 调 `navigator.setAppBadge(unread)` / `clearAppBadge()` 任务栏未读徽标。单测 `terminal-notify.test.ts` 3 + `src/tui/attention.test.ts` 1；`probe-web-ui.cjs` Badging API 断言。
- 真实 Chrome headless 探针（2026-12 Batch 18）：`scripts/probe-web-browser.mjs`（`npm run probe:web:browser`，Chrome 路径可用 `CHROME_PATH` 覆盖）通过 CDP 加载真实 `omni web --local` + mock 后端页面，实测模型/状态渲染、真实输入发送与流式回答/工具卡、`.citation-badge` 计算样式/标题提示、页面无异常/console.error；结果 Chrome/159.0.8154.113 PASS。未使用真实 DeepSeek 后端（环境无 OMNI/DEEPSEEK 密钥，用户配置密钥不擅自调用）；真实终端人工目检仍待人工完成。
- MCP Events 扩展与 daemon 订阅（2026-12 Batch 19）：`src/tools/mcp.ts` initialize capabilities 声明 `extensions: {'io.modelcontextprotocol/events': {}}`；`supportsEvents`（校验 capabilities.extensions）、`listEvents`（`events/list` 分页 ≤100，过滤缺 name/delivery/inputSchema/payloadSchema 的畸形项）、`pollEvents`（`events/poll {name, arguments?, cursor?}` → 标准化 events/cursor/truncated/hasMore/nextPollMs）；`McpServerHandle.events` 暴露 `{list,poll}`。`automations.ts` `automationEventFromMcpNotification` 特判 `notifications/events/event`（event=params.name，args=params.data，id=eventId，ISO timestamp→ms），`notifications/message` 等保持 event=method/args=params。新增 `src/agent/mcp-events.ts` `createMcpEventPoller(getHandles, executor, {intervalMs,directory,file,onRun})`：3s 下限轮询 active event 自动化，按 (server,event,args) 维护游标，按 handle 缓存事件类型，仅 delivery 含 `poll` 的类型拉取，`emitAutomationEvent(eventId)` 幂等，`pollOnce/start/stop`。接入：Web `startWebService` 启动 poller 并 server close 停止（`onRun` 广播 `automations.updated`）；TUI `createLocalAutomationScheduler` 接收 `deps.getMcpHandles` 启动/停止 poller（interactive 传 `runOpts.mcpHandles`）；daemon `connectDaemonMcp` 读取受信任目录配置 `mcpServers`，`onNotify` 推送桥接 + handles 供 poller，`--once` 先 `pollOnce` 再 `tickAutomations`、前台 daemon 启动 poller 并在退出时 closeMcpClients。`scripts/mock-mcp.mjs` 宣告 events 扩展并实现 `events/list`（`job.polled` poll）与 `events/poll`（首次返回 `mcp-poll-evt-1` cursor `mock-cursor-1`，后续空）；`scripts/probe-automations-daemon.ts` #5 验证 `omni automations daemon --once` 连接 mock-mcp 触发 event code action（state/done/lastOutput=poll:done）；`automations.test.ts` 9（映射 + 游标/幂等/非 poll 跳过）。
- mini/console 终端通知与焦点跟踪（2026-12 Batch 19）：`src/output/terminal-notify.ts` 新增 `FOCUS_REPORT_ENABLE/DISABLE`（DECSET 1004）、`focusKeyDirection`（`ESC[I`/`ESC[O`）、`installTerminalFocusReporter`（TTY 开启 1004，keypress 吞焦点键 `miniHandled/miniBuffered` 并回调焦点，卸载还原）、`emitAttention`（安全调用 Output.onAttention）。`src/cli/interactive.ts` 为 mini/console 注入 `terminalAttention` 到 `out.onAttention`，`attention.notifications && TTY` 时启用焦点上报并跟踪 `terminalFocused`，回合结束（completed/aborted）派发 done，退出清理；`ConsoleOutput` 在 `onRequestFailed`/`requestApproval`/`askUser`/`askQuestions` 触发 error/permission/question；`MiniOutput` 在 `onRequestFailed`/`requestApproval`/`askUser`/`askQuestions` 触发（TUI 已有 `TuiSession.onFocusChange`）。单测 `terminal-notify.test.ts` 5（新增焦点上报/吞键/卸载 + emitAttention + ConsoleOutput attention）。
- Electron 原生任务栏徽标与通知提示音（2026-12 Batch 19）：`electron/bot-utils.cjs` `normalizeSettings` 新增 `sound`（默认 false）；`main.cjs` `rendererBadge` + `applyBadge()` 合并 `Math.max(rendererBadge,pendingCount)`，调用 `app.setBadgeCount(total)`（macOS/Linux）与 Windows `mainWindow.setOverlayIcon(icon, 'N 条未读')`，`updateTray` 同步刷新；受信 IPC `omni:set-badge`（校验 0..999 数字，`assertSender`）与 `omni:pet-chat` `set-badge` action；`desktopInfo`/`setBotSettings` 校验/持久化 `sound`，系统通知 `silent: !settings.sound`；`preload.cjs`/`pet-chat-preload.cjs` 暴露 `setBadge`；`web/index.html` 桌面设置新增 `#desktop-sound`，`web/app.js` 读写 sound 且 `renderNotificationBadge` 优先 `desktop.setBadge(unread)`（Electron 原生）再回退 Badging API。`electron/main.test.cjs` 28 项（新增原生徽标/pending 合并/IPC 信任/非法值/提示音 silent 断言）。
- 真实 Chrome headless 复跑（2026-12 Batch 19）：`npm run probe:web:browser` 继续通过（Chrome/159.0.8154.113，真实发送/流式回答/工具卡/citation 样式/无页面异常，mock 后端）。
- MCP Events stream/header/schema 与游标持久化（2026-12 Batch 20）：`src/tools/mcp.ts` `McpTransport.request` 增加 extraHeaders；新增 `openSubscription`（stdio 订阅表按 `_meta['io.modelcontextprotocol/subscriptionId']` 路由 `notifications/events/*`，`notifications/cancelled` 中止；HTTP POST SSE 长连接逐帧解析，id 响应/中止/错误结算 done）；`McpClient.openEventStream` 处理 active/heartbeat/event/error/terminated 并过滤 payloadSchema 不匹配事件；`parseMcpEventHeaders`（properties 链 + token + primitive 类型 + 重复检测）、`buildMcpParamHeaders`（`Mcp-Param-<header>`，非 ASCII/特殊值 `=?base64?...?=`）、`validateMcpSchema`（object/array/string/number/integer/boolean/null + required/properties/additionalProperties/items/enum/allOf/anyOf/oneOf/minLength/pattern 等子集，非法 fail-closed）；`listEvents` 跳过非法 x-mcp-header，缓存 knownEvents；`pollEvents` 校验 arguments、带镜像头、过滤 payload 不匹配项。`src/agent/mcp-events.ts` push 订阅循环（`syncPushStreams`：desired 集合管理/自动 abort 过期流/流结束按已保存游标与 active 状态重连）、游标落盘 `<automations.json>.mcp-events.json`（`cursorsFile` 可覆盖、原子 rename、容忍损坏）；`pollOnce` 在 `start()` 后 push 接管 push+poll 类型，未启动（`--once`）回退 poll。`scripts/mock-mcp.mjs` 增加 `events/stream`（active + event cursor c1 + result）与 `job.push`/`job.header` 事件类型；`probe-automations-daemon.ts` 增加前台 daemon `events/stream` push 触发 event code action + cursor 持久化断言；`automations.test.ts` 11（x-mcp-header/Schema 校验、push 订阅与游标落盘）。
- Code Mode 进程级隔离与写工具（2026-12 Batch 20）：新增 `src/agent/automation-code-sandbox.ts` `AUTOMATION_CODE_CHILD_RUNNER`（纯 Node 子进程脚本：读 stdin JSON，root realpath 目录边界，read_file/list_directory/search_code/write_file/edit_file 只读/受限写工具，工具按静态扫描授权冻结，vm context 仅注入 `__omniJson` 与 tools，上下文内 console 捕获日志，`codeGeneration:{strings:false,wasm:false}`，JSON 序列化返回值）；`canIsolateAutomationCode()`（Node ≥22 且非 bun/electron）与 `runCodeInIsolatedChild`（`spawnSync(process.execPath, ['--permission','--allow-fs-read=<root>', ...(hasWrite?['--allow-fs-write=<root>']:[]), '-e', runner], {input: JSON})`，超时/失败返回错误或回退）。`automations.ts` 工具目录扩为 `read_file/list_directory/search_code/write_file/edit_file`（写/改 1MB 上限、目录边界/realpath 符号链接保护），`runCodeAutomationAction` 优先子进程隔离，低版本/不可用回退加固 vm（JSON 输入、上下文内 console、无宿主 input/console 对象）；单测新增 write/edit、目录逃逸拒绝、`input.constructor.constructor('return process')` 逃逸失败。
- MCP Events 心跳/maxAgeMs/游标锁/list_changed（2026-12 Batch 21）：`src/tools/mcp.ts` `openEventStream` 维护 `heartbeatMs`（默认 30000，active 通知可改）与 `lastHeard`（active/event/heartbeat/error/terminated 刷新），50ms 定时器检查 `Date.now()-lastHeard > heartbeatMs*3` → `timedOut=true` + onError(`心跳超时`) + sub.abort()，done 返回 `error`（abort()/正常 done 清理定时器）；`pollEvents`/`openEventStream` 输入支持 `maxAgeMs`，带 cursor 时缺省附带 1h；新增 `dispatchNotification`/`installNotifyBridge`（stdio/HTTP GET 通知统一入口，`notifications/events/list_changed` 递增 `eventListVersion`）与 `getEventListVersion()`，`McpServerEvents.listVersion()`。`src/agent/mcp-events.ts`：`replayLimitMs` 选项（缺省 3600000）随游标传给 poll/stream；`acquireCursorLock`（`<cursorFile>.lock` `openSync('wx')` + PID/stale 10s + 5ms `Atomics.wait` ≤500ms）与 `updateCursorFile`（加锁读盘合并本地游标→写盘→回填内存），`stop()`/`start()` 清理也走加锁写；`eventTypesOf` 缓存 `{promise,at,version}`，`listVersion` 变化或 30s TTL 到期重新 `events/list`。`scripts/mock-mcp.mjs` 增加 `job.silent`（events/stream 只回 active heartbeatMs=50，随后静默）；`automations.test.ts` 12（新增 maxAgeMs/锁文件释放、listVersion 缓存失效、真实 stdio mock-mcp `job.push` push 与 `job.silent` 心跳超时）。
- Code Mode 正则扫描（2026-12 Batch 21）：`automations.ts` `stripJsNonCode` 增加正则字面量启发式（上一有效字符为表达式起点/运算符时跳过 `/.../flags`，保留字符类与转义），避免代码内 `/tools\.read_file\(/` 被误判为工具调用；动态属性/`.call` 仍拒绝；单测补充。
- MCP truncated/hasMore 续拉与心跳续订（2026-12 Batch 22）：`src/agent/mcp-events.ts` pollOnce 对每条匹配事件循环最多 20 批：首请求若持久化 cursor 为字符串则带 `maxAgeMs: replayLimitMs`，后续 `hasMore && progressed` 立即以新 cursor 续拉（不等待 3s 间隔），每批 `setCursor` 落盘；`truncated` 批次边界按 cursor 续接，eventId 幂等复用。`scripts/mock-mcp.mjs` 新增 `job.replay`（poll 第一批 truncated+hasMore c1 → 第二批 c2）与 `job.heartbeat`（active heartbeatMs=50 + 每 25ms heartbeat 刷新 cursor → event → result）；`automations.test.ts` 13（fake poll 断言 cursor 序列 [null,'replay-c1']、runCount 2、cursor 文件 replay-c2；真实 stdio mock-mcp `job.heartbeat` 不超时且收到事件、`job.replay` poll 两批）。
- Code Mode 词法扫描器（2026-12 Batch 22）：`automations.ts` 用 `tokenizeJsForTools` 替代简单字符剥离：识别行/块注释、单双引号字符串、正则字面量启发式、模板字符串与 `${}` 递归表达式；对 `tools` 标识符要求紧邻 `. name (` 且非属性访问（`obj.tools` 跳过、`?.`/`[`/赋值/`.call` 拒绝）；拒绝源码中 `\` 转义标识符（防 `\u0074ools` 绕过）；`validateAction` 创建/更新时以 `vm.Script` 校验语法并返回 `code action 语法错误`；模板表达式内的静态 `tools.read_file(...)` 授权并在子进程/回退沙箱真实执行。单测补充正则、模板、注释分隔 token、转义标识符拒绝、语法错误、模板执行。
- Attention 提示音（2026-12 Batch 23）：`config.attention` 新增 `sound`（默认 false）/`volume`（0..1 默认 0.5）/`sounds`（default/question/permission/error/done/subagent_done → 音频文件）；`src/output/terminal-notify.ts` `createTerminalAttention` 对齐 OpenCode attention.ts：事件 kind 映射音效名、单事件 `notification`/`sound` 覆盖、通知按 `condition` 而音效默认 `always`；自定义文件经 `afplay -v`（macOS）/`paplay --volume`（Linux）/`SoundPlayer`（Windows）后台播放，缺省回退终端 BEL；返回 `{ ok, notification, sound, sent, method?, soundName?, skipped? }`。TUI/mini/console 共用；`config.schema.json`/`omni.example.jsonc` 同步。测试：`terminal-notify.test.ts` 新增音效映射/音量夹取/覆盖/BEL 回退与空消息 skipped。
- Anthropic 引用 prepass（2026-12 Batch 23）：`consumeAnthropicStream` 维护 `serverUseById`，结果块按配对 `server_tool_use.kind` 判定来源登记（搜索结果登记全部 http(s)；`web_fetch_tool_result` 仅配对 use.kind=deep_search 登记，结果块无 kind 也正确）；`web/app.js` 的 server `web_open`（实时/历史）不再向引用来源 `area.sources` 追加 URL（对齐 DeepSeek SourceRegistry prepass 仅搜索结果/deep fetch 编号）。`anthropic.test.ts` 新增配对 prepass 编号测试。
- MCP 镜像头重试与游标检查点（2026-12 Batch 23）：`src/tools/mcp.ts` 新增 `McpProtocolError`（保留 JSON-RPC error.code）与 `mcpErrorFromJsonRpc`（stdio/HTTP/订阅统一），`listEvents` 全分页成功后整体替换 `knownEvents`（下架类型清理），`pollEvents`/`openEventStream` 捕获 `-32020` 后 `refreshEventListForRetry` 重新 `events/list` 校验声明并重试一次；`openEventStream` 支持 `onActive({cursor,truncated,heartbeatMs})` 与 `terminated` 结算 error；`src/agent/mcp-events.ts` 新增 `onActive` 回调（首帧/truncated 提示可能跳过事件，active.cursor 按上游语义：有事件时保持输入 cursor）、逐事件游标检查点（末事件使用新 cursor，事件交付后再落盘，批次结束 heartbeat 检查点）。`scripts/mock-mcp.mjs` 新增 `job.mismatch`/`job.mismatchpush`（首次 -32020 重试成功）。`automations.test.ts` 14（新增真实 stdio 重试 + fake active/truncated/游标检查点）。
- Code Mode 模块导入拦截（2026-12 Batch 23）：`automations.ts` 字符串 token 解码常见转义（`decodeJsStringSource`），扫描拒绝 `import`/`require` `"tools"`（含 `\u0074ools` 转义）以及非字面量/动态 `import`/`require` 模块名，普通字面量模块不误伤。
- Code Mode AST 扫描（2026-12 Batch 24）：新增 `src/agent/code-mode-scan.ts`（`acorn@^8` 作为直接依赖，对齐 OpenCode `packages/codemode/src/codemode/scan.ts`）：解析完整 JS AST（允许顶层 return/await/import 声明），提取静态 `tools.<path>(...)`（支持点链与静态字符串下标、嵌套调用首见顺序、模板 `${}` 表达式）；按词法作用域忽略局部遮蔽的 tools（函数参数/块/for·for-in·for-of/switch/类 static block/catch）；跟踪自由全局引用（fetch/Bun）与模块加载；拒绝转义标识符（`\u0074ools`）、动态下标、可选链、`.call/.apply/.bind`、别名/传递 tools、import/require tools 与动态模块名；带源码行列定位与 16 条扫描缓存。`automations.ts` `scanCodeToolPaths` 改为调用 AST 扫描并保留 5 文件工具授权目录；`validateAction` 继续以 `vm.Script` 做包装语法校验。进程级隔离扩展到 Node ≥20（20/21 `--experimental-permission`，≥22 `--permission`；不支持/启动失败回退同进程加固 vm）。测试：automations 15（新增静态下标/嵌套顺序/作用域遮蔽/动态拒绝/模板/调度/游标保护）。
- Attention 内置音效包（2026-12 Batch 24）：`terminal-notify.ts` 纯代码合成 16-bit mono PCM WAV 六类音色（default/done 上行双音、question 三连上行、permission 双脉冲、error 下行低音、subagent_done 轻快高音），落盘 `$OMNI_ATTENTION_SOUND_DIR` 或 `os.tmpdir()/omni-attention-sounds-<uid>` 并复用；配置自定义文件不存在时回退内置资源（OpenCode soundCandidates 语义），内置/播放器不可用时回退 BEL；`terminal-notify.test.ts` 8（内置 WAV 头/大小/幂等/独立音色/回退）。
- MCP 调度与游标保护（2026-12 Batch 24）：`src/agent/mcp-events.ts` 新增 `now`/`pollIntervalFloorMs` 选项，按 (server,event,args) 记录 `nextPollAt`，批次结束后延迟 `max(3000, nextPollMs)`（上游 sleep 语义），错误按间隔下限退避；`events/stream` 重连退避已确认 active 从 1s 重新指数翻倍至 30s（±20% 抖动），按 key 去重最近 100 个 eventId；poll/stream 统一 4096 游标上限保护（超大游标拒绝/忽略，持久化超大旧游标回退 null）。`automations.test.ts` 15（nextPollMs 长间隔/3000 下限/超大游标拒绝与旧游标回退）。
- Anthropic/Web 引用单注册表（2026-12 Batch 24）：`mapServerToolUseToOmni` 为 open_page/find_in_page/read_link 的 args 透传 `kind`；`web/timeline.js` 新增 `collectServerCitationSources(blocks)` 实现 DeepSeek SourceRegistry prepass（配对 server_tool_use；搜索结果全登记、`web_fetch_result` 仅配对 use.kind=deep_search 登记、open_page/find/read_link 不登记）；Web 历史回放先预登记来源再渲染 serverTools，实时 `web_open` 仅 `args.kind=deep_search` 时登记抓取来源；`timeline.test.ts` 与 `probe-web-ui.cjs` 历史引用角标断言覆盖 deep_search 抓取来源。
- Code Mode TypeScript 与 MCP 工具桥（2026-12 Batch 25）：新增直接依赖 `sucrase@^3.35.1`；`src/agent/code-mode-scan.ts` `compileCodeAction` 用 `(async function(input){ "use strict"; code })` + `transform(['typescript'], keepUnusedImports)` 擦除 TS 注解/interface/type/`as`，acorn 提取函数体 JS 并缓存 16 条；`scanCodeModeProgram` 扫描编译后 JS（保留 `\u0074ools` 等转义检测），`validateAction` 用编译后 JS 做 async vm 语法校验。`src/agent/automation-code-sandbox.ts` 子进程 runner 改为 stdin JSON 行协议（首行 payload + 后续 `call_result`）+ async vm 包装（支持 `await`）+ 宿主工具桥 `bridgedTool`；新增 `runCodeInIsolatedChildAsync`（spawn + stdout `{type:'call'}`/`{type:'result'}` JSON 行，超时/回退 null）。`src/agent/automations.ts` 新增 `AutomationExecutor.codeMcpTools`、`runCodeAutomationActionAsync`（executeAction 使用）、`isMcpCodeToolName`/`scanCodeToolPaths(..., { allowedMcpTools, allowMcpPattern })`；`createAutomation`/`updateAutomation` `allowedMcpTools` 白名单校验；`src/tools/mcp.ts` 新增 `createMcpCodeToolInvoker`/`listMcpCodeToolNames`（仅已发现 handles.tools，错误转文本）；`src/web/server.ts`、`src/tui/local-automations.ts`、`src/cli/automation.ts`（daemon 可变句柄闭包）接线 MCP 桥；Web/TUI 创建 automation 时传已发现工具名。测试：automations 16（TS 执行/白名单/真实 stdio mock-mcp 调用/不可用与异常返回）；`probe-automations-daemon.ts` 新增 daemon `--once` 连接 mock-mcp 后 `tools.mockmcp_ping` code action 断言。
- Code Mode 权限与沙箱加固（2026-12 Batch 26）：`AutomationCodePermission = 'webfetch'|'execute'` 存入 `AutomationCodeAction.permissions`（normalize/validate 持久化，未知权限拒绝）；`scanCodeToolPaths(..., { permissions })` 对 `fetch` 要求 `webfetch`（否则 `需在 action.permissions 中声明 "webfetch"`）、`tools.run_command` 要求 `execute`（否则报错），`run_command` 加入 `AUTOMATION_CODE_TOOL_NAMES`（文件 5 工具常量拆分 `AUTOMATION_CODE_FILE_TOOL_NAMES`）。`automation-code-sandbox.ts` `childArgs` 在 webfetch 且 Node 支持 `--allow-net` 时追加该标志；子进程 runner 新增 vm 预置闭包：同步文件工具（`__omniSyncBridge` 返回字符串）、异步宿主工具（`__omniAsyncBridge` 回调传字符串，支持 MCP/run_command）、安全 fetch 包装（`__omniFetchBridge` 在宿主侧执行 http(s) fetch：15s 超时/1MB 截断/headers/method/body，回传 JSON 字符串，vm 侧生成 response-like 对象）；宿主函数/宿主 Promise 不直接进入 vm，防 `globalThis.tools.x.constructor('return process')` 与 fetch 响应 constructor 逃逸。`automations.ts` 回退 vm 同样使用 `buildVmToolPrelude`（隐藏 syncBridge，仅暴露 vm 领域 tools）；`run_command` 宿主执行 `runCommandHost`（shell -c、cwd=automation.directory、超时/1MB/4000 字符截断、失败 `错误：` 文本）；`runCodeAutomationAction` 同步路径拒绝 fetch/run_command/MCP（需异步调度器）；`runCodeAutomationActionAsync` 按权限桥接 run_command / MCP / fetch，回退环境对 fetch/MCP 明确报错。`src/safety/automation.ts` 新增 `createAutomationToolGate`（复用 Safety + policy：默认 safe 档位、读档硬拒、approvalMode prompt/writes 必需审批时无人值守拒绝并附说明、approve 放行、审计）；`createMcpCodeToolInvoker(getHandles, { gate })` 被拦截返回 `已拦截：原因`；Web/TUI/daemon 执行器接入配置 getter（TUI `getSafetyConfig`、daemon `loadConfig(directory)`）。测试：automations 17（fetch/run_command 权限校验与真实本地 HTTP fetch、响应对象逃逸被 blocked、run_command 成功/失败输出、工具宿主函数逃逸被 blocked、MCP Safety 闸门 read/prompt/approve/异常 fail-safe）。
- Code Mode Safety 上下文（2026-12 Batch 27）：`src/safety/automation.ts` `createAutomationToolGate(getConfig, { requestApproval, summarize })` 支持自定义审批回调与摘要（缺省 run_command summary=`$ command`）；`AutomationExecutor` 新增 `codeToolGate`/`codeApproval`；`executeAction` 缺省构造 safe gate；`runCodeAutomationActionAsync` fetch 执行前以伪工具 `web_fetch`（approvalMode auto）过 gate，run_command 每次宿主调用以真实 args 过 gate（危险规则/自定义 dangerousPatterns/read 档位拒绝/审批拒绝返回 `已拦截：…`，不执行命令）；Web/TUI/daemon 统一创建 gate 并同时用于 `codeToolGate` 与 MCP invoker gate；`probe`/单测传 auditLog:false 避免污染。新增 `src/safety/automation.test.ts`（safe 归一化、run_command 摘要与 XDG 临时 audit.log 落盘、默认无人值守拒绝、custom requestApproval 拒绝 feedback/允许、read 档位拒绝 web_fetch）。
- Anthropic/Web 引用单一注册表（2026-12 Batch 27）：`Output.onCitation?` 可选钩子；`loop.ts` 传入 `consumeAnthropicStream.onCitation`（http(s) 过滤）调用 `output.onCitation` 并把 `assistantMsg.citations`（http(s) url/title）随消息持久化；`messages.ts` NON_STANDARD_FIELDS 加入 `citations`（回传模型前剥离，Anthropic preserve 仍保留 serverTools）；`web/events.ts` 新增 `citation` 事件，`WebOutput.onCitation` 广播；`web/app.js` SSE 白名单加入 `citation`，`bus.on('citation')` 早于正文标记更新当前 `currentAssistant._sources`（或待建 reply area）；客户端 `web_search`/`web_fetch`（实时/历史）不再登记引用来源编号，仅服务端 prepass/deep_search fetch/citation 来源进入；`web/timeline.js` `collectServerCitationSources(blocks, citations)` 在服务端来源后按 citations 顺序追加新 URL；历史回放支持仅有 citations 无 serverTools 的 assistant 消息；`mock-server.mjs` 增加 cite-only citation（服务端来源 1..4 后为 [citation:5]）；`probe-web` R2/R4/R5 断言 SSE citation 事件、正文 `[citation:1][citation:5]`、citations 落盘与第二轮不泄漏；`probe-web-ui` 历史角标第 3 来源；`timeline.test.ts` 扩展 citations 参数/去重/非 http。
- MCP poll 显式 heartbeat 检查点（2026-12 Batch 27）：`McpEventPollerOptions.onHeartbeat` 每批结束在游标落盘后回调 `{ server, event, cursor, events, truncated, batch, initial }`；payloadSchema 过滤掉全部事件时仍回调并落盘 result.cursor（上游 payload filter 丢末事件后 heartbeat 仍提交检查点语义）；测试覆盖 truncated 批次 heartbeat 与丢弃事件心跳。
- Code Mode 审批 UI 接线与 MCP 缺口提示（2026-12 Batch 28）：`AutomationExecutor` 新增 `codeGateConfig`（动态读取 permission/auditLog/dangerousPatterns）与 `codeApproval(req, record)`；`executeAction` 每次按 record 构造 gate，`runCodeAutomationActionAsync` 将 gate 作为第三参传给 `codeMcpTools`（`createMcpCodeToolInvoker` 支持按次 gate 覆盖）。Web `automationCodeConfig` 读取 `runOpts.permission ?? cfg.permission`，`codeApproval` 调用 `pendingRegistry.addApproval(record?.sessionId || automation:<id>, req)`（SSE `approval.request`/轮询恢复/notification center 既有审批卡支持一次、本会话记住、拒绝并说明）；TUI `LocalAutomationDeps.requestApproval` 透传 `TuiOutput.requestApproval`（审批卡 + 会话记忆 + 反馈）；daemon 无 UI 保持默认拒绝。`mcp-events.ts` onActive 增加 `source: 'poll'|'push'`；Web server `announceMcpGap` 用 `pushWebNotificationRecord`（key `mcp-gap:<server>:<event>:<cursor>`、notifKey `notif.mcpGap`）写通知中心并 emit `mcp.gap`；Web app 新增 zh/en `notif.mcpGap`、SSE `mcp.gap` → toast + 当前会话 meta 警示；TUI local scheduler 新增 `onGap`，interactive 推通知中心 info + toast + warn 行；daemon `logGap` console.warn；`probe-web-ui.cjs` 新增缺口提示检查（82 checks），`probe-automations-daemon.ts` 新增 `job.replay` 缺口日志与 runCount 断言。测试：automations 19（新增 TUI codeApproval 允许/拒绝说明、TUI scheduler truncated onGap）。
- 真实浏览器审批/缺口与 TS 边界（2026-12 Batch 29）：`scripts/probe-web-browser.mjs` 在真实 Chrome/159 headless 页面中：① `bus.emit('mcp.gap')` 断言 `#messages .meta-line` 与 `#notifications .notify-text`；② 通过 API 创建 `ask` 档位 automation（`run_command` execute 权限），真实点击 `#interaction-stack .interaction-card.approval` 的允许（primary）/拒绝并说明（输入 `.approval-feedback-input` 提交）/本会话记住（secondary-button）按钮，断言第 4 次触发无审批卡且直接执行 `browser-approval`、拒绝说明回传 `已拦截：…浏览器拒绝说明`；③ `probe-web-browser` 输出 `mcp-gap-smoke`/`approval-smoke`，`page-errors: []`、`console-errors: []`。`automations.test.ts` 20（新增 TS 边界：`const n: number = 'not-number'` 不阻止执行、enum/type-only import/satisfies 正常、装饰器语法拒绝），说明类型擦除行为与 OpenCode psychoscript 一致（不对动作做 tsc 类型检查）。`npm test` 295/295。
- Web 审批超时与 mini/console 调度（2026-12 Batch 30）：`src/web/state.ts` `pendingRegistry.addApproval(sessionId, req, opts?: { timeoutMs?: number })`（`PendingApproval` resolve 包装清理定时器；超时删除 `approvals` 条目、广播 `approval.resolved { sessionId, approvalId, allow:false, timeout:true, feedback:'审批等待超时（…s 未响应）' }`、resolve 同样 feedback；REST/cancelPending 正常 resolve 自动 clearTimeout；timer.unref）；`src/web/output.ts` PendingRegistry 签名同步；`src/web/server.ts` `automationApprovalTimeoutMs()` 读取 `OMNI_AUTOMATION_APPROVAL_TIMEOUT_MS`（缺省 120000，上限 24h）传给 `codeApproval`；`src/web/state.test.ts` 新增超时/及时响应清理测试。`src/cli/interactive.ts` 本地模式（`!runOpts.remote`）且 `listAutomations()` 存在 active 时启动 `createLocalAutomationScheduler`：`getCurrentSessionId`、`isBusy`、`injectIdle`（`safePrompt(); rl.write(text+'\n')`）、`enqueueCurrent`（miniBuffer `enqueue('queue')` / console `pendingConsoleAutomationPrompts` 定时 flush）、`getMcpHandles`、`getSafetyConfig`（runtime `permission`）、`requestApproval`（`out.requestApproval`）、`onRun`（dim 自动化结果行）、`onGap`（黄色 ⚠ 缺口文案 + `emitAttention(out,{kind:'error'})`）、`runOpts.onMcpNotify` 转发；退出前 `stop()`。`npm test` 296/296、`scripts/feature-tests/mini.ts` 通过。
- 共享 Server 端口自相碰撞坑：broker 发现记录只写当前 `runtimeDir()`（`OMNI_SERVER_RUNTIME_DIR`，缺省 `~/.config/omni/runtime/`）下的 `server.json`，但 `ensureSharedServer`（`src/server/manager.ts`）启动端口缺省仍是 3080。用临时 runtime 目录跑探针/手工测试时**必须同时隔离端口**——传 `port: 0`/`server _run --port 0` 或具体空闲端口（注意 `OMNI_WEB_PORT=0` 会被 `|| 3080` 吞掉回到 3080），否则测试 broker 占住 3080 而正常客户端在默认目录找不到它，测试进程退出未回收成孤儿后，后续 `dev:tui`/`server ensure` 报「共享服务启动失败（退出码 1）」且 `server.log` 全是 `EADDRINUSE`。排查：`lsof -nP -iTCP:3080 -sTCP:LISTEN` 看 PID，再 `lsof -p <pid>` 看其 stdout 是否指向临时目录的 `runtime/server.log`；确认无运行任务后用该临时 `server.json` 的 token 调 `POST /_omni/shutdown`（`{"force":true}`）优雅停掉（连带回收 worker 并删其记录），不要直接 `kill`。
