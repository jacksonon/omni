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
  "plugins": ["my-plugin"],              // 启用的插件（2026-09）：~/.config/omni/plugins/<名>/plugin.json，加载 skills/agents/hooks/mcpServers
  // 手动覆盖上下文窗口（单位 token，如 512000 = 512K；缺省跟随模型自动；/context 256|400|512|750|1000|默认 调整并持久化）
  // "contextLimit": 512000,
  "preloadFiles": true,                   // 预载任务文本中出现的相关文件（默认 true）
  "allowSubagents": true,                 // 启用子代理 delegate 工具（默认 true）
  "skills": true,                          // 启用技能（SKILL.md）发现与 skill 工具（默认 true）
  "reasoningEffort": "medium",             // 当前模型思考级别（reasoning_effort；不配置 = 不带该参数，用模型默认）
  "reasoningEffortOptions": ["low", "medium", "high", "xhigh", "max"], // /variants 思考级别选项——优先级：不写=查表（models.dev）→ 未命中回退默认档位（low/medium/high/xhigh/max + none/auto）；写了（含空数组=明确关闭）则最高优先
  "statuslineAlign": "center",             // 兼容保留（底部状态行已移除，忽略）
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
                                      //   protocol = 传输协议 completions（默认，/chat/completions）/ responses（/responses；muse-spark 等 Responses-only 模型，未配时按名自动走 responses，Chat 400 协议不支持也会自动切一次）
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
- **扩展**：`src/hooks/` 生命周期自动化 · `agent/plugins.ts` 插件系统 · MCP `tools/mcp.ts` + `mcp-oauth.ts`。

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
