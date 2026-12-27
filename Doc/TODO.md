# TODO — Omni 可做事项清单（1.0 调研规划 + 持续演进 backlog）

> **合并说明**（2026-09-01）：本文档由原 `Doc/TODO.md`（持续演进 backlog，2026-08-17 调研）与
> `Doc/TODO-1.0.md`（1.0 全市场调研与版本规划，2026-08-22 调研）合并而来；两部分信息全部保留，
> 勾选状态已按当前落地情况统一回填（✅ = 已完成基线，不再重复做）。
>
> 文档结构：
> - **第一部分 当前待办**：全部未完成项汇总（优先看这里）；
> - **第二部分 1.0 调研与规划**：调研范围、市场全景、差距矩阵、1.0 TODO（P0/P1/P2）、发布工程、不做清单、领先项、信息来源；
> - **第三部分 持续演进 backlog**：十二节已完成基线 + 少量待办（1.0 完成项已回填）。
>
> 优先级：P0 = 高价值低成本（短期可做）/ 1.0 定义项；P1 = 高价值中成本；P2 = 低优先/重投入。
> 完成一项 → 同步更新 AGENTS.md 路线图摘要与 `Doc/evolution-log.md`。

---

## 第一部分 当前待办（未完成项汇总）

2026-10-26 已补充两项体验：桌面剪贴板/截图选区入口（附件预览、独立快捷键、工作区草稿接力）；
记忆来源与适用性复核（文件/依赖声明/锁文件基线，变化标记待复核，明确确认后更新）。
实现与验证边界见 `Doc/evolution-log.md` 当日记录。

同日宠物第二轮体验已补充空闲注视/v2 16 向、点击拖动反馈及分级提醒节奏，并新增原创小狗；实施与验收见 `Doc/specs/omni-pet.md` 第 11–12 节。GUI 新会话/快速窗口的模型与权限浮层裁切、采集图标入口已同步修复。

2026-12-16 完成 **Codex 0.177.4 / OpenCode 2.5.1 上游对齐 Batch 1**：TUI `Ctrl+P` 命令面板、Web `Cmd+K` 统一“搜索一切”与命令目录补齐、跨端 `/copy` 目标选择器（整条回复/代码块/引用）、CLI `/thinking`、TUI `/pwd` `/warnings` `/rollout` `/recap` `/stop` 及 Web `/recap` 已落地。审计基线、差距矩阵与后续批次（Statusline/终端标题、Keymap、转录查找/键盘选区、模型 Picker、服务端持久队列/Stash 等）见 `Doc/upstream-alignment-2026-12.md`，验证边界见 `Doc/evolution-log.md` 当日记录。

2026-12-26 完成 **Batch 2（直接对照 Codex / OpenCode / DeepSeek chat-demo 开源源码复刻）**：mini 转录展开 F3/Ctrl+F 查找与 Alt+R raw、审批「拒绝并说明…」反馈；TUI `keybinds`/leader 配置与 `/keymap` 捕获；Web 深度思考/智能搜索开关、消息编辑/重新生成、侧栏时间分组与思考标题；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第四节。

2026-12-26 完成 **Batch 3（源码复刻）**：TUI `terminal.title`、`tui.statusLine` + `/settings statusline`、模型 Picker 搜索/收藏/最近/variant 徽标；mini Codex 命名 `mini.statusLine`、动态终端标题与 Ctrl+V 剪贴板图片粘贴；Web `web_search`/`web_fetch` 来源摘要 + 右侧来源面板；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五节。

2026-12-26 完成 **Batch 4（源码复刻）**：Web 继续生成（`continueIndex`/`continue.start`/前缀合并）、历史 ZIP 导出/导入（`src/web/archive.ts`，兼容 DeepSeek chat-demo v3 归档、设置「数据」页）；TUI Ctrl+V 剪贴板图片粘贴、vision 附件、`[图片]` 文本内联预览与排队保留图片；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之二节。

2026-12-26 完成 **Batch 5（源码复刻）**：Web 消息版本分支（`src/web/branches.ts` 版本树 + 侧车持久化、`selectBranch` 切换与 `branch.changed`、用户/助手消息 `‹ 1 / N ›` 切换器、编辑/重新生成保留旧分支及子分支）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之三节。

2026-12-26 完成 **Batch 6（源码复刻）**：TUI 会话查找（`session.find`）、键盘选区与 Markdown/HTML 语义复制、Alt+R 原始输出；服务端持久输入队列（侧车 JSONL + REST + SSE + 自动出队/取消保留/重启唤醒）、Prompt Stash（共享 JSONL + REST + TUI/Web 入口）、Web 队列 Take Back（不覆盖草稿）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之四节。

2026-12-27 完成 **Batch 7（源码复刻）**：跨端主题系统（共享主题目录 + 内置/自定义主题 JSON、TUI `/settings theme` 搜索/高亮即预览/Enter 持久化/Esc 还原、`config.theme` 解析与持久化、Web `/api/themes` + 命名主题搜索/预览 CSS 变量/提交/还原）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之五节。

2026-12-27 完成 **Batch 8（源码复刻）**：TUI 模型 Picker 变体同选与 Provider 过滤、pending 队列接入持久 inbox（共享 Server `/inbox` + `inbox.updated`/本地侧车 JSONL、服务端跳过 TUI 自动出队避免双发）；Web 消息附件卡片（缩略图/失败态/文件卡/点击预览）；ZIP 导出/导入图片原件与分支树侧车；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之六节。

2026-12-27 完成 **Batch 9（源码复刻）**：Web 回复步骤时间线（`web/timeline.js` 归并 thinking/搜索步骤与来源编号、`.reply-area` 可折叠标题与「已思考（用时 N 秒）/正在搜索/正在浏览网页/已停止」、搜索 wip/失败/无结果状态）；导出选项（Markdown/JSON、project/temp、Thinking/Tools/Sanitize、复制或保存 `session-<uuid>.<md|json>` 结果弹窗，`src/web/session-export.ts` 单测）；消息级 fork（完整会话/用户消息倒序、beforeIndex 分叉并恢复提问与附件到输入框、「从此消息分叉」按钮）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之七节。

2026-12-27 完成 **Batch 10（源码复刻）**：多问题提问工作流（`ask_user` `questions` 数组 / header / 选项描述 / 单选多选 / 逐题进度与 `answers` 矩阵 / OpenCode 同款回传；TUI 逐题面板 ←→ 草稿恢复、Web 多问题卡片、mini/Console 逐题菜单、Server `/ask` answers 与远端转发）；多决策审批（`ApprovalResponse` allow+remember、TUI `[y]/[a]/[n]/[d]` 拒绝说明输入、Web 审批卡本会话记住/拒绝并说明、Server 会话审批记忆自动放行与 `approval.resolved` remember/feedback 广播）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之八节。

2026-12-27 完成 **Batch 11（源码复刻）**：托管 worktree（`src/agent/worktree.ts`、TUI `/worktree`、Web `/api/worktrees` + 模态框；新建/切换/脏改动 force 确认清理/失败回滚）；通知分类与未读（TUI/Web permission/question/done/error/subagent/info、未读徽标与会话标记、`/notifications` 过滤/已读/清空、Web 点击通知跳转会话与 localStorage 持久化）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之九节。
2026-12-27 完成 **Batch 12（源码复刻）**：可执行插件（`plugin.json` `commands`/`executable` 动态导出 commands/hooks/tools、错误隔离、受信加载）；自定义命令（`src/agent/custom-commands.ts` Markdown frontmatter/全局/项目/插件/配置优先级、模板参数与 shell 插值、未信任禁用 shell；TUI `{prompt}`/Web `/api/commands`+`/api/command`/mini·console 本地与远程）；Automations（`src/agent/automations.ts` at/every/cron + prompt/shell + expires/timeout、Web `/api/automations` + 2s 调度器、TUI/Web `/automations` 面板；后台调度仅 Web/共享 Server）；Web 时间线 Open/Find/ReadLink 页面级行（`web_fetch` wip ReadLink→done Open，`search_code` Find，实时+历史）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之十节。
2026-12-27 完成 **Batch 13（源码复刻）**：Automations 时区与补跑对齐（IANA tz cron/墙钟、非法时区校验、every 相位保持与停机单次 late、手动 run 不标 late、重启持久化）；DeepSeek deep_search/image_search 时间线（`web_search deep=true`/显式工具名/args.kind → 深搜与图片文案、实时+历史 kind、`timeline.deepSearching`）；mini 自定义命令真 PTY（`mini-custom-command-pty.py` + mock echoUser + `mini.ts` 7 断言：config 模板、项目 Markdown shell 插值、可执行插件 handler）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之十一节。
2026-12-27 完成 **Batch 14（源码复刻）**：Web 会话级 cwd/worktree 独立绑定（`RunOptions.cwd`/`ToolContext.cwd` 贯通 loop/context/main/sandbox/review/delegate/thinking；`WebSession.cwd`/`SessionConfig.cwd` 与 `meta.project` 持久化、`runtimeFor` 按会话 cwd 与 `workspaceBaseRuntime` 缓存、`bindSessionWorkspace` 清理旧上下文脚手架；检查点/斜杠命令/fork/export/worktree 绑定使用会话 cwd；`POST /api/sessions/:id/workspace`、`/api/worktrees/switch {sessionId}`、`session.workspace` SSE、Web worktree 面板会话级切换；共享 Server 内部 worker 保留工作区隔离）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之十二节。
2026-12-27 完成 **Batch 15（源码复刻）**：通知服务端存储与跨客户端同步（`state.ts` 内存权威列表/幂等推送/已读/清除；`emitEvent` 自动事件通知 + `notifications.updated` SSE；`/api/notifications` 列表/push/read/clear-read；Web 本地 localStorage 与服务端列表合并、`_seq` 去重、推送/已读/清除同步；`probe:web` Q1–Q3、`probe-web-ui.cjs` 77 checks、`state.test.ts` 单测）；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之十三节。
2026-12-27 完成 **Batch 16（源码复刻）**：Automations 独立守护进程与本地 TUI 后台调度（CLI `omni automations daemon/list/run/emit/...`、跨进程锁、`startAutomationScheduler`；TUI 本地 2s 调度空闲注入/繁忙入队/跨会话 inbox；prompt `--web` 投递或 inbox 回落）；event trigger + node:vm code action（state/done/send、日志、超时、非法字段拒绝、lastEventId 幂等、`/api/automations/events`、TUI/Web 入口）；探针 `scripts/probe-automations-daemon.ts`、`probe-tui-custom-auto.ts`、`probe:web` O3、单测；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之十四节。
2026-12-27 完成 **Batch 17（源码复刻）**：DeepSeek `server_tool_use` 事件流桥接（`protocol: "anthropic"` `/anthropic/v1/messages` 请求/SSE 状态机、六类服务端工具 → Omni 工具事件、read_link 签名历史回传、assistant.serverTools 持久化、Web 时间线 Open/Find/ReadLink/Search 实时与历史回放）；Web 跨工作区会话直接加载不切全局 workspace + 新建草稿 cwd 显式传递；worktree 绑定会话删除保护（409 + boundSessions）；通知落盘 `$XDG_CONFIG_HOME/omni/notifications.json` + 锁合并 + 跨工作区 worker 轮询同步 + 事件 key 命名空间 + 浏览器系统通知（设置开关/后台弹出/点击标读/权限回退）；`anthropic.test.ts` 8、`probe:web` P5/Q4/R1–R5、`probe-web-ui.cjs` 80 checks、`probe:bot` 25 项；证据/验证见 `Doc/upstream-alignment-2026-12.md` 第五之十五节。
2026-12-27 完成 **Batch 18（源码复刻）**：DeepSeek 兼容补齐（`[citation:N]` 角标生成/Web 实时+历史渲染可点击 badge/缺失来源移除/模型历史剥离；`message_delta.title` 写入首轮空标题会话并落盘广播；anthropic 子代理 delegate/resume 与跨协议 fallback 回退）；Automations 补齐（MCP 通知流自动订阅 event trigger（Web/TUI 本地）、code action 静态 `tools.<name>()` 扫描授权 + 只读三工具限定目录 + 动态/未知/fetch/Bun 拒绝、CRUD 跨进程锁）；终端/系统通知（`attention` 配置 + TUI focus 跟踪 + OSC9/OSC777/BEL/tmux DCS；Web Badging API 任务栏未读徽标）；真实 Chrome headless + mock 后端探针 `npm run probe:web:browser` PASS；验证：`npm test` 274/274、`probe:web` 全通过（含 O4/R6/R7）、`probe-web-ui.cjs` 81 checks、`probe:bot` 25、TUI 探针 + desktop 27；证据/验证边界见 `Doc/upstream-alignment-2026-12.md` 第五之十六节（真实 DeepSeek 后端与真实终端人工目检待用户凭证/授权）。
2026-12-27 完成 **Batch 19（源码复刻）**：MCP Events（SEP-3415）扩展 `events/list` 分页 + `events/poll` 游标与轮询桥接（`mcp-events.ts`，Web/TUI 本地/daemon 接入，daemon 受信配置 mcpServers + push/poll + `--once`，mock-mcp 扩展 + `probe-automations-daemon` MCP 轮询用例）；mini/console 终端通知与 DECSET 1004 焦点跟踪（`installTerminalFocusReporter`/`emitAttention`/`cli/interactive`/ConsoleOutput/MiniOutput）；Electron 原生任务栏徽标 `app.setBadgeCount`/`setOverlayIcon` + 受信 `omni:set-badge` IPC + 通知提示音 `sound` 设置（desktop 28 项）；验证 `npm test` 277/277、`probe:web` 全通过、`probe-web-ui` 81、`probe:web:browser` PASS、`probe:bot` 25、TUI 探针 + `probe-automations-daemon` MCP 轮询；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之十七节。
2026-12-27 完成 **Batch 20（源码复刻）**：Code Mode 进程级隔离（Node ≥22 `--permission --allow-fs-read/write` 子进程 + stdin JSON + 子进程 vm + 上下文 console；低版本/Electron/bun 回退加固 vm；防 host constructor 逃逸）+ 写工具 `write_file`/`edit_file` 静态授权限定目录；MCP Events `events/stream` 长连接推送（stdio 订阅路由 + HTTP POST SSE）、游标落盘 `<automations.json>.mcp-events.json`、`x-mcp-header`→`Mcp-Param-*` 镜像、JSON Schema 子集校验（args/payload）；mock-mcp 新增 `job.push`/`job.header`/`events/stream`，daemon 探针新增 push 长连接触发用例；验证 `npm test` 279/279、`probe:web` 全通过、`probe-web-ui` 81、`probe:web:browser` PASS、`probe:bot` 25、`probe-automations-daemon` poll+push、TUI 探针、desktop 28；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之十八节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 21（源码复刻）**：MCP Events 健壮性补齐（events/stream 心跳看门狗 3×heartbeatMs 超时 abort/error 重连；events/poll·stream `maxAgeMs` 重放窗口缺省 1h；游标文件跨进程锁 `.mcp-events.json.lock` + 合并写；`notifications/events/list_changed` 版本失效事件类型缓存 30s TTL）；Code Mode 静态扫描正则字面量感知（避免 `/tools\./` 误判，动态调用仍拒）；mock-mcp `job.silent` 静默流；验证 `npm test` 280/280、`probe:web` 全通过、`probe-web-ui` 81、`probe:web:browser` PASS、`probe:bot` 25、`probe-automations-daemon` poll+push、TUI 探针、desktop 28；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之十九节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 22（源码复刻）**：MCP Events `hasMore`/`truncated` 分批立即续拉（最多 20 批、cursor 每批落盘、maxAgeMs 仅持久化游标首请求）+ `events/stream` 心跳续订验证（mock-mcp `job.heartbeat`/`job.replay`）；Code Mode `tokenizeJsForTools` 词法扫描器（注释/字符串/正则/模板 `${}` 递归、拒绝 `\uXXXX` 转义标识符、动态属性拒绝）+ 创建/更新 `vm.Script` 语法校验 + 模板表达式内静态工具授权执行；验证 `npm test` 281/281、`probe:web` 全通过、`probe-web-ui` 81、`probe:web:browser` PASS、`probe:bot` 25、`probe-automations-daemon` poll+push、TUI 探针、desktop 28；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之二十节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 23（源码复刻）**：Attention 提示音对齐 OpenCode（`attention.sound`/`volume`/`sounds`、事件音效映射 done/permission/question/error/subagent_done、单事件覆盖、系统播放器/BEL 回退、结果 ok/notification/sound/skipped；schema/example/单测）；Anthropic 引用 prepass 对齐 DeepSeek view.ts（server_tool_use 配对 + deep_search kind 判定，结果无 kind 正确；Web server `web_open` 不登记引用编号）；MCP `-32020` 镜像头不匹配自动重新 events/list 并重试 poll/stream（`McpProtocolError`、knownEvents 重建）、active/truncated 回调与逐事件游标检查点（mock `job.mismatch`/`job.mismatchpush`）；Code Mode 拒绝 import/require tools（含转义）与动态模块名；验证 `npm test` 285/285、`probe:web` 全通过、`probe-web-ui` 81、`probe:web:browser` PASS、`probe:bot` 25、`probe-automations-daemon` poll+push、TUI 探针、desktop 28；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之二十一节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 24（源码复刻）**：Code Mode 改 acorn 完整 JS AST 扫描（`code-mode-scan.ts` 对齐 OpenCode codemode/scan.ts：静态下标/嵌套首见序/作用域遮蔽/globals·modules 跟踪/转义标识符/可选链与别名拒绝/16 条缓存）+ 进程隔离扩展 Node ≥20（20/21 `--experimental-permission`）；Attention 内置六类合成 WAV 音效资源包 + 缺失自定义文件回退内置/不可用 BEL；MCP poll 按 `max(3000, nextPollMs)` 调度（注入时钟）、stream 指数退避/seen 去重/4096 游标保护；Anthropic/Web 单一 prepass 引用注册表（`collectServerCitationSources` + live deep_search 抓取登记 + kind 透传）；验证 `npm test` 288/288、`probe:web` 全通过、`probe-web-ui` 81、`probe:web:browser` PASS、`probe:bot` 25、`probe-automations-daemon` poll+push、TUI 探针、desktop 28、`bun` bundle 通过；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之二十二节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 25（源码复刻）**：Code Mode TypeScript 支持（sucrase 类型擦除 + 编译缓存 + async 包装/校验）；MCP 工具桥（`allowedMcpTools` 创建白名单 + `codeMcpTools` executor + 异步子进程 JSON 行协议 `runCodeInIsolatedChildAsync` + `createMcpCodeToolInvoker`；Web/TUI/daemon 接线；真实 stdio mock-mcp code action 调用与 daemon 探针）；验证 `npm test` 289/289、`probe:web` 全通过、`probe-web-ui` 81、`probe:web:browser` PASS、`probe:bot` 25、`probe-automations-daemon`（含 MCP 工具 code action）、TUI 探针、desktop 28、`bun` bundle（4.75MB）；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之二十三节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 26（源码复刻）**：Code Mode `webfetch`/`execute` 显式权限（fetch 需 webfetch + Node `--allow-net` + 安全 JSON 回调包装；run_command 需 execute + 宿主桥 cwd/timeout/1MB；未知权限拒绝）；vm 工具宿主函数逃逸加固（子进程与回退 vm 均用 vm 领域闭包包装，防 `tools.x.constructor('return process')`/fetch 响应逃逸）；MCP code 工具桥接入无人值守 Safety 闸门（`createAutomationToolGate`：config permission/audit/dangerousPatterns + approvalMode，需审批默认拒绝返回 `已拦截：…`；Web/TUI/daemon 接线）；验证 `npm test` 290/290、`probe:web` 全通过、`probe-web-ui` 81、`probe:web:browser` PASS、`probe:bot` 25、`probe-automations-daemon`、TUI 探针、desktop 28、`bun` bundle（4.77MB）；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之二十四节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 27（源码复刻）**：Code Mode webfetch/execute 纳入 Safety 无人值守闸门/审批/审计（`codeToolGate`/`codeApproval`、run_command 真实 args 过 gate 与 `$ command` 摘要、Web/TUI/daemon 共用；safety 审计/审批测试）；Anthropic/Web 引用单一注册表闭环（`Output.onCitation`→`citation` SSE、`assistantMsg.citations` 持久化且请求剥离、history prepass 追加 citation-only URL、客户端 web_search/web_fetch 不再影响 citation 编号；mock cite-only → probe R2/R4/R5 `[citation:1][citation:5]`、probe-ui 第 3 角标）；MCP poll 每批 `onHeartbeat` 检查点（丢弃事件仍落盘 cursor）；验证 `npm test` 292/292、`probe:web`、`probe-web-ui` 81、`probe:web:browser` PASS、`probe:bot` 25、`probe-automations-daemon`、TUI 探针、desktop 28、bundle 4.77MB；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之二十五节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 28（源码复刻）**：Code Mode `codeApproval` 接入 Web/TUI 交互审批 UI（Web pendingRegistry 审批卡 SSE/轮询恢复，一次/本会话记住/拒绝说明；TUI TuiOutput 审批卡；MCP invoker 按次 gate 覆盖；probe-web O5 端到端验证）；MCP 事件流缺口提示接入 Web/TUI/daemon（onActive.source、Web 通知中心 info + `mcp.gap` SSE toast/时间线、TUI 通知/toast/warn、daemon 日志；probe-web-ui 82 checks 与 daemon job.replay 缺口断言）；验证 `npm test` 294/294、`probe:web`、`probe-web-ui` 82、`probe:web:browser` PASS、`probe:bot` 25、`probe-automations-daemon`、TUI 探针、desktop 28、bundle 4.77MB；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之二十六节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 29（源码复刻）**：真实 Chrome headless 探针扩展（真实 DOM `mcp.gap` toast/时间线；真实审批卡点击一次允许/拒绝并说明/本会话记住后免卡片直接执行）；Code Mode TypeScript 边界单测（类型不匹配/type-only import/enum/satisfies 行为与上游 psychoscript 类型擦除一致，装饰器拒绝）；验证 `npm test` 295/295、`probe:web`、`probe-web-ui` 82、`probe:web:browser`（含 approval-smoke/mcp-gap-smoke，page/console errors 空）、`probe:bot` 25、`probe-automations-daemon`、TUI 探针、desktop 28、bundle 4.77MB；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之二十七节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。
2026-12-27 完成 **Batch 30（源码复刻）**：Web 审批超时（`pendingRegistry.addApproval` timeoutMs、超时拒绝带 feedback + approval.resolved(timeout)、清理定时器、Web codeApproval 默认 120s 可 env 覆盖、state 单测）；mini/console 本地 automation scheduler + MCP 缺口提示（active 自动化时启动，rl.write/buffer/inbox 注入，runtime permission/审批 out.requestApproval，onGap 黄字 + attention，onMcpNotify 转发，退出 stop；mini feature tests 通过）；验证 `npm test` 296/296、`probe:web`、`probe-web-ui` 82、`probe:web:browser` PASS（approval-smoke/mcp-gap-smoke）、`probe:bot` 25、`probe-automations-daemon`、TUI 探针、desktop 28、bundle 4.78MB；证据/边界见 `Doc/upstream-alignment-2026-12.md` 第五之二十八节（真实 DeepSeek/Anthropic 凭证授权与真实终端人工目检仍待用户）。

| 待办项 | 内容 | 详见 |
|---|---|---|
| ✅ **/rewind 三模式**（P0-1，已落地） | code-only / conversation-only / both + 恢复前预览确认 + 100 个/30 天滚动上限 | 二·D.1 P0-1 · 三·第五节 |
| **Terminal-Bench / SWE-bench 接入**（P2） | 社区基准套件（重投入，容器化环境，OpenHands Docker 沙箱参考） | 三·第十一节 |
| ✅ **agent teams 完整版**（P2，已落地） | 共享任务看板（task_board）+ SendMessage 互发消息 + 并发预算治理（maxConcurrentSubagents）+ `/team` 树形协调可视化（第一百七十八次） | 二·D.3 · 三·第六节 |
| **云端远程任务执行**（P2） | 需托管面与容器编排，慎重评估投入产出 | 二·D.3 |
| **移动审批流**（P2） | Web PWA 化 + approval push 通知 | 二·D.3 |
| **语音输入/听写**（P2） | 通知流才是刚需，语音属边缘 | 二·D.3 |

### 2026-09 市场对齐补充待办（详见第二部分 I 节）

| 待办项 | 内容 | 优先级 |
|---|---|---|
| ✅ **DYN 动态工作流 / Mission 编排** | 动态工作流计划（模型出计划、引擎按依赖执行）+ 共享任务列表 + SendMessage + 并发预算 + `/team` 可视化 | P1 |
| ✅ **PLG 插件包格式** | plugin.json 统一打包 skills/subagents/hooks/MCP + 安装/移除/列举生命周期 + 三端命令 | P1 |
| ✅ **FLT 舰队视图 / 后台子代理** | TUI `/tasks` 运行中任务面板（后升级为 Agent View，见下）+ delegate 后台执行 + Web 远程接入令牌 | P1 |
| ✅ **子代理任务中心（Agent View）** | `/tasks` 可寻址线程 + 钻取完整 transcript + 对已完成子代理带原上下文续跑（resume subagents）+ 三端面板 + 会话持久化回灌（对标 Claude Code /tasks 与 Codex agent thread；第二百六十四次） | P1 |
| ✅ **MCP elicitation / sampling / 2026-07-28** | 服务器反向请求（用户提问/模型采样）+ 协议版本 + 分页发现 + DCR/CIMD | P1 |
| ✅ **AI 自动审批** | `autoReview` 模型审阅层（对标 Codex --approve-for-me），不改变沙箱边界 | P1 |
| ✅ **BTW 旁问（/btw）** | 不打断任务的侧问（对标 Claude Code `/btw`）：当前对话快照 + 只读工具迷你循环，答案不进历史；`--keep` 留在上下文（第二百四十七次） | P2 |
| ✅ **会话 pin / archive** | SessionMeta 增加 pinned/archived，列表置顶/归档分组 + 三端命令 | P2 |
| ✅ **会话内 /cd** | 运行中切换工作目录（TUI/CLI） | P2 |
| ✅ **TUI Vim 键位** | 输入框 Vim 模式（normal/insert + 基础 motions + 可配置） | P2 |
| ✅ **LSP 导航深化** | LSP 客户端（definition/hover/references/documentSymbol，按需启动） | P2 |
| ✅ **会话内容脱敏** | 持久化/回放时 redact 密钥（sk-/Bearer/AWS 等模式） | P2 |
| ◐ **Windows 沙箱** | AppContainer 等价物（需原生模块；当前为文档 + fail-closed 语义 + 单测桩，待 Windows CI 验证） | P2 |

---

## 第二部分 1.0 调研与规划（原 TODO-1.0.md）

> 调研时间：2026-08-22 · 方法：六路并行在线调研（websearch/webfetch，官方文档与 release notes 优先）
> 覆盖 **30+ 款工具**：终端 CLI / 开源终端 harness / 商业 IDE / VS Code 插件 / 云端自主平台
> 详细原始报告（开源终端 harness 专篇）：`research-terminal-agents-2026.md`
> **定位结论：1.0 不是功能堆料，而是「补齐行业标配 + 放大已有领先项 + 发布工程化承诺」。**

### A. 调研范围与方法

| 线 | 对象 |
|---|---|
| A 终端 CLI | Claude Code、OpenAI Codex CLI、Gemini CLI / Antigravity、Qwen Code、Amazon Q + Kiro CLI、Warp、Aider |
| B 开源终端 harness | opencode V2、Goose（Block→Linux Foundation）、Crush（Charm）、Amp（Sourcegraph）、Factory Droid、Plandex、gptme / Mentat |
| C 商业 IDE | Cursor、Windsurf（→Devin Desktop）、GitHub Copilot 全家桶、Zed、JetBrains Junie、Trae、AWS Kiro |
| C' VS Code 插件 | Cline、Roo Code、Kilo Code、Continue.dev |
| D 云端自主平台 | Devin、OpenHands、Google Jules、Codex Cloud、Claude Code on the web、Copilot coding agent、Cursor Cloud、SWE-agent 家族 |
| E 横向趋势 | 标配能力收敛清单、前沿差异化方向、1.0 版本发布惯例 |

每个工具按统一维度采集：核心循环与工具集、上下文管理、子代理/编排、hooks/skills/plugins、
MCP、记忆、会话管理（checkpoint/rewind/fork/share）、权限与沙箱、headless/CI/server、
模型配置（多 provider/variants/fallback）、评测成绩、UI/UX 差异化、近半年新特性。

### B. 市场全景

#### B.1 半年洗牌大事记（2026 上半年）——可持续性警示

- **Roo Code 关停**（2026-05 归档）：团队认为「IDE 不是编码的未来」转向 Slack-first 云 agent；
  其 shadow-git checkpoint 设计被 Cline v4 吸收——**好设计可以比项目活得久**。
- **Continue.dev 被 Cursor acqui-hire 后关停**（2026-06）：BYOLLM 先驱终章。
- **Windsurf → Devin Desktop**（Cognition 2026-06 更名）：Cascade 被 Devin Local 重写取代。
- **Goose 移交 Linux Foundation**：vendor-neutral 治理先例；「不卖模型只做宿主」定位。
- **opencode 公司化**（Anomaly Innovations）：160K+ stars 开源第一，配套 Zen 模型网关与企业版。
- **Amp 激进做减法**：去广告改订阅、删 custom commands（用 skills 取代）、杀编辑器扩展。
- **Aider 停滞**：无 MCP/subagents 导致掉队，社区转向 fork——git-native 与 repo map 仍被称道。
- **Plandex 实质死亡**：创始人离职、Cloud 停服、13 个月无发版——单维护者脆弱性标本。
- **资本侧**：Factory $150M Series C @$1.5B；SpaceX 收购 Cursor（所有权链 Continue→Cursor→xAI）。
- **Claude Code v2.x**：Remote Tasks / Routines、Code Review GA、sandbox runtime 独立开源包。
- **Copilot CLI GA + Agent HQ**：第三方 agents（Claude/Codex/Gemini/Cognition）平台化接入。

> **教训**：单维护者 + 托管云依赖 = 脆弱。可持续正解 = 开放治理 + client/server 多前端架构 + 本地优先。

#### B.2 形态收敛共识

| 阵营 | 已收敛的范式 |
|---|---|
| 终端 CLI | hooks 生命周期 + SKILL.md 技能 + subagents + checkpoint/rewind + OS 沙箱 + headless exec + AGENTS.md 记忆 |
| 商业 IDE | rules 文件体系 + 代码库索引 + checkpoints + 后台云 agent + MCP 市场 + Memories |
| VS Code 插件 | BYOK + Plan/Act 分离 + checkpoints + MCP 市场（赛道剧烈洗牌，只剩 Cline/Kilo 两强且都在多端化） |
| 云端平台 | 异步容器任务 + setup 快照 + diff→PR + GitHub/Slack 分派 + 移动审批 + 本地↔云端接力 |
| 共通底座 | MCP 全面普及（OAuth/registry）；SKILL.md 成为跨家通用语；ACP 编辑器互操作协议兴起 |

#### B.3 评测水位与信任危机

- SWE-bench Verified 自报普遍 **75–80%**（GPT-5.2 / GLM-5.2 80%、Sonnet 4.6 79.6%），
  但真实任务（SWE-bench Live / 长时程研究）掉到 **20–40%**——厂商转向私有评测与合同承诺。
- Terminal-Bench 2.0：GPT-5.5 82.2%、Fable 83.8%（TB2.1）领跑。
- 关键研究结论：同一模型在不同 harness 下通过率只差 0–8pp，但 **token 成本差 40 倍**——
  评测单元应是 harness-model pair，需同时报告完成率、token 成本、失败类别。

#### B.4 对 omni 的八条收敛判断

1. **客户端-服务端多前端是必答题**：opencode 五前端同核、Crush workspace、Droid Sessions API——
   「全局单运行」假设会被淘汰。
2. **SKILL.md 已是通用语**：六家支持，omni 渐进披露方向正确。
3. **子代理从「能派」到「能管」**：并发上限/超时/白名单是及格线；差异化在角色级模型路由、
   worktree 隔离、防递归约束。
4. **权限光谱两极分化**：Amp 默认零审批 vs opencode/Droid 细粒度默认问；中间态（omni safe 分级 +
   工作区信任）是多数用户甜点；值得抄 bash glob 规则与 fail-fast 只读默认。
5. **MCP 进入深水区**：OAuth 全面落地；Goose 把 Apps/Elicitation/Sampling 做成护城河。
6. **记忆仍是洼地**：除 Amp 条件注入与 gptme lessons 外无人做出学习闭环——omni 反而领先。
7. **沙箱标准 = OS 原语 + 网络 allowlist + 凭证 masking**，Windows fail-closed 是短板高发区。
8. **后台/远程任务三模式收敛**：云端跑批 / 本地常驻编排 / issue→PR 事件驱动。

### C. 行业标配 vs omni 现状（差距矩阵）

> 以下矩阵为 **2026-08-22 调研时点快照**；1.0 期间多数差距已补齐（见 D 节勾选状态）：
> #1 rewind 基础版 · #2 Web 多会话并发 · #3 providers/元数据/fallback · #4 沙箱 fs 维度 + 网络代理/
> masking/fail-closed · #5 子代理 worktree 隔离 · #6 hooks 事件扩展 · #8 MCP annotations/registry ·
> #9 记忆结构化升级 · #10 Headless 协议冻结 + omni-action · #11 压缩 2.0 + LSP 反馈 · #12 本地后台任务
> 队列 + Web 收件箱 · #13 浏览器一键预设 · #14 `/spec` 三件套。

| # | 维度 | 行业标杆做法 | omni 现状（调研时点） | 差距 |
|---|---|---|---|---|
| 1 | Checkpoints/Rewind | Claude /rewind（对话+代码双向、100 个/30 天）；Roo shadow git；Cline 每工具快照；Windsurf 命名快照 | 仅 /undo（write_file 快照栈）；现已有 /rewind 基础版（纯文件快照，第一百六十四次） | ★★★ 最大差距 |
| 2 | 多会话并发 | opencode 五前端同核 + 会话树；Crush workspace 隔离；Droid Sessions API | Web 全局单运行（现为 P0-2 多会话并发，已落地） | ★★★ |
| 3 | 模型配置 | providers 分组 + limit/modalities 元数据 + 命名 variants + fallback chain（opencode/models.dev） | 扁平 models 表；per-model variants 已有；无元数据/无 fallback | ★★★（需求修订见第三部分第七节） |
| 4 | 沙箱 | Seatbelt/bwrap + 网络 allowlist 代理 + 凭证 masking；Codex 三平台 fail-closed；Zed 默认开启 | sandbox-exec/bwrap 仅文件系统维度 | ★★★ |
| 5 | 子代理编排 | 角色级模型路由（Droid Mission）；worktree 扇出；团队化（共享 todo/互发消息） | delegate 定义文件 + /orchestrate 已有；缺 worktree 隔离（P0-6 已落地） | ★★ |
| 6 | Hooks | Claude ~30 事件五类型；Copilot pre/postToolUse；Crush 格式兼容 | 9 事件 JSON 协议 | ★ 小步扩展 |
| 7 | Skills 生态 | 六家支持 SKILL.md 标准 + 团队仓库分发 | 已兼容 + frontmatter 扩展 | ✓ 领先 |
| 8 | MCP | OAuth 普及、tool annotations、registry 一键装、Apps/Elicitation | stdio/HTTP + OAuth + resources/prompts | ★ 小步跟进 |
| 9 | 记忆 | Claude auto memory（MEMORY.md+主题文件）；Amp globs 条件注入 | autoMemory/TTL/memory_search/嵌套 AGENTS.md | ✓✓ 领先（加大投入） |
| 10 | Headless/CI | exec --json 冻结协议 + 官方 GH Action + SDK 包 | exec + stream-json + schema 校验 + mcp-server | ★ 缺冻结承诺与官方 Action |
| 11 | 上下文管理 | cache-aware 多层压缩、clear_tool_uses、LSP 反馈进上下文（opencode/Crush 招牌） | summarizeAt + repo map + 文件预载 | ★★ |
| 12 | 后台任务 | 全行业铺开（云端跑批/本地常驻/事件驱动三模式） | 无 | ★★ 可 P2 后置 |
| 13 | 浏览器使用 | Playwright MCP + chrome-devtools-mcp 双雄已成标配 | 无（可借 MCP 预设补齐，无需自研） | ☆ 低成本 |
| 14 | Spec-driven | Kiro EARS 三件套（requirements/design/tasks）；Droid spec mode | /plan 只读规划 + /goal 目标循环 | ★ |

### D. 1.0 版本 TODO

> 优先级：**P0 = 1.0 的定义项（不完成不叫 1.0）**；P1 = 竞争力增强；P2 = 远期/按需。
> 完成一项 → 同步更新 AGENTS.md 路线图摘要与 `Doc/evolution-log.md`。

#### D.1 P0 —— 定义项

- [x] **P0-1 会话检查点 `/rewind`（三模式）**（对标 Claude Code /rewind + Roo shadow-git 遗产）：
      **基础版已落地**（第一百六十四次：每轮用户消息提交后把工作区「已跟踪且已修改」文件快照进
      `.omni/checkpoints/<会话id>/<N>.json` 纯文件方案——不依赖 shadow git，无 git 目录也可用；
      `/rewind` 无参列出 / `<N>` 回滚工作区文件，对话历史保留；CLI/TUI/Web 三端。详见第三部分第五节）。
      **三模式已落地**（第二百四十四次）：恢复选项 **code-only / conversation-only / both** 三选
      （检查点新增 `msgCount` 对话快照位；`--code` 只回滚文件 / `--chat` 只截断对话（含会话文件
      `truncateSessionFile`）/ `--both` 双向；旧检查点无 `msgCount` 仅支持 `--code`）；
      恢复前 diff 预览（文件 Δ + 对话截断条数，`buildRewindPreview` 三端同文案；CLI 非 `--yes` 时
      readline 确认，TUI 检查点面板→模式菜单两步确认，Web 面板模式切换 + `uiConfirm` 确认）；
      滚动上限（单会话 100 个 + 30 天过期，`pruneCheckpoints` 写盘后自动裁剪，序号按最大 +1 防复用冲突）。
- [x] **P0-2 Web/Electron 多会话并发运行**（已落地：per-session runOpts 原型链克隆 + 独立 undo/events/abort + 全局并发上限 + 后台收件箱 + 前端徽标/按钮全对齐）：per-session runOpts 克隆 + 独立 Safety 闸门 /
      UndoStack / events / abortSignal；全局并发上限与会话级排队治理；
      这是 client/server 架构的成人礼（opencode 教科书级参照）。
- [x] **P0-3 模型层重构落地**（providers 分组 + limit/modalities/capabilities 元数据 + 命名 variants + 跨端点路由 + `{env:VAR}` + max_tokens + 模型发现 + 配置向后兼容）（即第三部分第七节修订需求）：providers 分组（一个 baseURL 挂多模型）
      + limit/modalities/capabilities 元数据 + 命名 variants 叠加层 + provider fallback chain
      + architect/editor 跨端点路由 + `{env:VAR}` 密钥引用 + max_tokens 按 limit.output 下发
      + /v1/models 发现与列表增强。**扁平 models 表与顶层 baseURL/apiKey 解析已移除（第一百六十九次），providers 为唯一端点格式。**
- [x] **P0-4 沙箱 2.0**（网络白名单过滤代理 + fail-closed + 凭据 masking + 策略文件写保护；Windows fail-closed 文档说明）：出站流量走内置代理按 hostname 白名单放行
      （不解密 TLS）；凭证 masking（沙箱内读到 sentinel 占位符，代理注入真实值）；
      Windows 无 bwrap/sandbox-exec 等价物时 **fail-closed 默认开**（`sandboxFailClosed` 缺省在沙箱启用时为 true，
      显式 false 才降级；网络白名单无法内核强制的平台——Linux/firejail——同样拒绝）；
      settings 类文件自动 deny 写入防策略篡改。
- [x] **P0-5 Headless 协议冻结 + omni-action**（`schemas/*.v1.json` + `config.schema.json` + `omni-action` + `Doc/Headless-Protocol.md` + 发布工程脚本）：stream-json 事件名/payload 发布 JSON Schema
      并 semver 承诺（破坏性变更升 minor+弃用窗口）；会话 JSONL 行结构与 mcp-server 协议面明示冻结；
      发布 `omni-action`——只读 job 生成 patch → 独立 job 开 PR（密钥隔离，升级现有 examples/ci 模板）。
- [x] **P0-6 子代理 worktree 隔离**（`delegate` worktree 参数 + `ToolContext.cwd` 贯穿 + 对比统计/合并提示/清理）：delegate 增加 worktree 选项——并行子代理各自在独立 git worktree
      运行防写冲突，结束后可选合并/保留/清理（对标 Droid `--worktree`、Amp/Cursor 并行模式）。

**验收线**：以上 6 项全部落地 + 探针回归全绿 + eval:mock 100% + 新增场景快照全绿
（P0-1 三模式已于第二百四十四次落地，6 项齐活）。

#### D.2 P1 —— 竞争力增强

- [x] **P1-1 hooks 事件扩展**（PermissionRequest / PostCompact / PostToolUseFailure + http handler 类型）：PermissionRequest（审批前介入）/ PostCompact / PostToolUseFailure；
      handler 类型增加 http（对标 Claude Code command/http/mcp/prompt/agent 五类型中的 http）。
- [x] **P1-2 记忆结构化升级**（MEMORY.md 索引 + topics/*.md + globs 条件注入 + TTL 归档；向后兼容遗留 AGENTS.md）：MEMORY.md 索引 + topics/*.md 主题文件渐进披露（对标 Claude Code
      auto memory）；后台整理循环（会话结束异步归并）；Amp 式 globs 条件注入
      （记忆条目声明 glob，命中任务上下文才注入）。
- [x] **P1-3 LSP 反馈进上下文**（`diagnoseAfterEdit` 配置，write_file 后跑快速检查回传诊断）（opencode/Crush 的招牌差异点）：diagnose 工具升级——至少 TS/Python
      内置语言服务器探测，编辑后把诊断实时回传模型自修复；只读、按需启动。
- [x] **P1-4 上下文压缩 2.0**（limit.context 窗口占比触发 + 工具结果折叠 clear_tool_uses 等价）：cache 友好的压缩顺序（避免打爆 prompt cache）；工具结果清理
      （clear_tool_uses 等价：保留最近 N 次工具原文、更早的折成摘要）；触发条件从消息数升级为
      context 窗口占比（依赖 P0-3 元数据）。
- [x] **P1-5 MCP 深水区**（tool annotations readOnlyHint 消费 + registry 一键安装 `/mcp install`）：tool annotations 消费（readOnlyHint → 免审批直通只读工具）；
      registry 一键安装（`/mcp install <registry-id>`）。
- [x] **P1-6 浏览器能力一键预设**（`omni preset browser` 写入全局配置）：`omni preset browser` = 安装 Playwright MCP +
      chrome-devtools-mcp 并写入配置（自动化找 Playwright、调试/性能找 DevTools）；
      不自研浏览器栈。
- [x] **P1-7 spec-driven 强化**（`/spec` 三件套：requirements-EARS/design/tasks 落盘 `.omni/specs/`，tasks 同步会话清单）：`/plan` 产物可落盘 `.omni/specs/<feature>/`三件套——
      requirements.md（EARS 格式验收条款）/ design.md / tasks.md；tasks 与 TodoWrite 打通逐项执行
      （对标 Kiro 方法论，轻量版）。
- [x] **P1-8 本地后台任务队列 + Web 收件箱**（`POST /api/tasks` + worker 自动建独立会话 + 实时状态 SSE + 前端面板）：cron/手动入队长任务，跑完 Web 通知 + diff 审查；
      云端远程执行不在本期（见不做清单）。
- [x] **P1-9 skills 生态完善**（`/skill validate` 校验 + 团队仓库分发文档 + `npx skills add` 已支持）：skills-ref validate 兼容校验（`/skill validate`）；
      团队 git 仓库分发（技能仓库独立存放、agent 可自己提交更新，对标 Amp）。
- [x] **P1-10 eval 成本效率报告**（headless eval 输出 token/成本/空转回合/失败类别；多模型对比已有）：完成率之外输出 token/解题成本、无动作轮次、失败类别向量；
      多模型对比表（harness-model pair 口径）。
- [x] **P1-11 OpenTelemetry 导出开关**（零依赖 OTLP/HTTP JSON 导出器 + loop 挂接；默认关、脱敏、fire-and-forget）：默认关、opt-in 显式、prompt 内容默认脱敏；
      指标族命名对齐 claude_code.* 惯例（session/token/cost/tool activity），Grafana 即插即用。

#### D.3 P2 —— 远期/按需

- [x] ~~ACP server 模式~~ **已落地**（`omni acp`——stdio JSON-RPC 端点 initialize / session/new /
      session/prompt / session/cancel，会话复用 JSONL 持久化；Zed/编辑器生态可把 omni 当 agent 后端。
      第一百六十四次，见第三部分第十二节）
- [x] ~~agent teams~~ **完整版已落地**（共享任务看板 task_board + SendMessage 互发消息 + 并发预算
      `maxConcurrentSubagents` + `/team` 树形面板；动态工作流编排见 D.1 DYN 项。第一百七十八次）
- [ ] 云端远程任务执行（需托管面与容器编排，慎重评估投入产出）
- [ ] 移动审批流（Web PWA 化 + approval push 通知）
- [x] ~~配置 profile 档案~~ **已落地**（config `profiles` 字段 + `--profile <名>` / OMNI_PROFILE，
      Codex profiles 对标。第一百六十四次，见第三部分第十二节）
- [ ] 语音输入/听写（通知流才是刚需，语音属边缘）

### E. 1.0 发布工程（非功能承诺）

1. **稳定性契约**：严格 semver；headless 输出格式、会话文件格式、mcp-server 协议面冻结
   （见 P0-5）；配置 schema 冻结 + 废弃字段保留一个周期别名；`--help` 与退出码语义视为公共 API。
2. **配置 schema 发布**：提供 `$schema` URL（JSON Schema 全字段 + 默认值 + 说明），
   编辑器自动补全/校验——对标 opencode config.json。
3. **文档完备度门槛**：安装、配置参考（全字段）、命令/工具/hook/skill 全参考、headless/CI 指南、
   安全模型说明（权限分级 + 沙箱边界 + 审计 = threat model 一节）、troubleshooting、llms.txt 索引。
4. **分发全覆盖**：npm 平台子包 ✓（已有）+ Homebrew formula + curl 安装脚本 +
   GitHub Release 原生二进制 ✓（已有）+ Windows winget/安装器；console/TUI/Web 同通道。
5. **遥测合规**：产品遥测默认关闭、opt-in 且显式；开启也默认脱敏 prompt/工具内容；
   环境变量级一键禁用；NO_COLOR 等环境约定尊重并在文档声明收集范围。
6. **质量信号公开**：发布 eval 报告（mock 回归 + 一组真实任务集完成率 + token 成本）
   + 快照/探针测试规模，作为「稳定」主张佐证。
7. **治理可持续**：多维护者培养 + 路线图透明（本文档公开演进），避免 Plandex 式单点风险。

### F. 明确不做清单（防范围蔓延）

- ❌ 自研浏览器自动化栈——用 Playwright/chrome-devtools MCP 预设（双雄已足够好）
- ❌ 自建模型网关/订阅转售——Zen/Amp 路线属重资产商业行为，与开源定位冲突
- ❌ Tab 补全类 IDE 功能——Amp 都砍掉了；omni 定位是 agent harness 不是补全引擎
- ❌ 云端托管 SaaS 服务——保持本地优先；远程执行仅留 headless 接口
- ❌ 重型 embedding 索引——repo map + LSP 轻量路线够用（Cursor 式后台索引成本高且非终端场景刚需）
- ❌ 语音原生交互——移动审批通知流才是真需求

### G. 领先项清单（1.0 重构中不得丢失，继续放大）

| 领先项 | 调研依据 |
|---|---|
| 记忆系统完整度（嵌套 AGENTS.md / TTL / memory_search 渐进披露 / autoMemory 去重合并） | 「记忆仍是洼地」——多数竞品只有静态 rules 文件 |
| headless `--output-schema` 结构化校验 | 同类 exec 命令普遍无 schema 校验 |
| 安全纵深体系（四级权限 + 审批队列 + 审计日志 + 工作区信任 + OS 沙箱） | 权限中间态是多数用户甜点 |
| mock eval 进 CI 的确定性验证文化 | 行业评测信任危机下的差异化可信度 |
| 中文优先 i18n TUI + 细腻交互（点击展开/待发送队列/steer 打断） | TUI UX 是 Crush/opencode 验证过的护城河方向 |

### H. 附录：主要信息来源

- 官方文档与 release notes：code.claude.com、openai/codex、opencode.ai/docs(v2)、models.dev、
  agentskills.io、modelcontextprotocol.io、kiro.dev/docs、ampcode.com、docs.factory.ai、
  block/goose、charmbracelet/crush、cline/roo/kilo/continue 官方仓库与 CHANGELOG
- 评测基准：swebench.com（Verified/Live 双榜）、tbench.ai（Terminal-Bench 2.0/Harbor）、
  mini-swe-agent 统一 bash-only 榜
- 研究：arXiv 2607.22585（harness-model pair 评测方法论）、arXiv 2601.11868（agent 综述）、
  SWE-EVO、METR 时间节省研究
- 本仓库配套原始报告：`research-terminal-agents-2026.md`

### I. 2026-09 市场对齐差距补充（第二轮调研）

> 调研时间：2026-09-11 · 方法：websearch 官方 changelog/release notes（Claude Code 2.1.267、
> Codex CLI 0.151.0、opencode 1.18.29、Copilot CLI 1.0.83、Factory Droid CLI/Desktop、
> Goose（AAIF）、Crush 0.91）。
> **结论：硬能力无掉队**（1.0 定义项全部落地）；剩余差距集中在三块「生态位」与一批低成本补课项。
> 以下为差异清单与实现要求（本批全部实现，状态随落地勾选）。

#### I.1 值得做的差距

- [x] **DYN 动态工作流 / Mission 级编排**（对标 Claude Code Dynamic workflows、Factory Droid Missions）：
      市场现状——Claude 支持模型自主生成动态工作流（`/workflows` 面板展示每个子代理的工具级
      进度与子任务列表，嵌套子代理 3 层）；Droid Missions 支持里程碑分解 + worker/validator
      双模型分工 + Mission Control 面板 + `droid exec --mission` 无头执行；Copilot `/fleet`
      多子代理并行。omni 现状——`/orchestrate` 是固定 pipeline（fan-out → 汇总 → 对抗审查），
      agent teams 完整版（共享任务列表 / SendMessage / 并发预算 / 树形可视化）未做。
      **实现要求**：① 共享任务列表（任务增删改查 + 认领/状态投影，子代理共享同一看板）；
      ② SendMessage（子代理 ↔ 主代理互发消息，运行中投递、结束后注入）；
      ③ 并发预算治理（delegate 并发上限配置 + 排队，超限不空转）；
      ④ 树形协调可视化（`/team` 命令 + TUI/Web 面板：任务看板 + 子代理树 + 状态）；
      ⑤ 动态工作流（`/orchestrate <任务>` 先由模型产出结构化工作流计划再执行，保留固定
      pipeline 作为回退；不引入 JS 脚本执行）。
- [x] **PLG 插件包格式与安装生命周期**（对标 Claude Code plugins、Codex Agent Plugins、
      Copilot /plugin 仪表盘）：市场现状——插件包统一打包 skills/hooks/MCP/commands 并经市场
      分发。omni 现状——能力分散（`npx skills`、MCP registry、`omni preset`、`.agents/subagents`、
      hooks 配置），无统一 manifest 与安装/更新/禁用生命周期。
      **实现要求**：① 定义 `plugin.json` 清单（name/version/description/author/skills/agents/
      hooks/mcpServers/commands）；② `omni plugin install <本地路径|git URL|npm 包>` → 复制/克隆到
      `~/.config/omni/plugins/<name>` 并写入全局配置；③ `list/remove/update` + config
      `plugins: []` 启用清单；④ 运行时加载：技能发现、子代理定义、hooks 合并、MCP servers 合并；
      ⑤ 三端命令 `/plugin ...`（TUI 面板 / CLI / Web 设置页）+ `omni plugin` CLI 子命令；
      ⑥ 只增不改、安装前展示清单（安全）。
- [x] **FLT 舰队视图 / 后台子代理 / 远程接入**（对标 Codex `codex agents` 仪表盘 + `codex queue`、
      Claude Agent View + Remote Control、opencode background subagents）：市场现状——统一面板
      管理所有运行任务（搜索/启动/打开/重命名/停止）、向本地或远程会话发消息、子代理后台执行。
      omni 现状——Web 已有多会话并发 + 侧栏；TUI 只有 `/session` 恢复面板；delegate 同步阻塞；
      无远程接入鉴权。**实现要求**：① delegate `background` 参数（立即返回、完成注入结果、
      可查询/停止）；② TUI `/tasks` 或 `/fleet` 面板（运行中会话/子代理/后台任务 + 停止操作）；
      ③ Web 运行中会话状态接口（若缺）；④ `omni web` 远程接入令牌（`--token`/OMNI_WEB_TOKEN，
      非回环地址必需）+ 跨会话消息端点复用（`codex queue` 等价）；⑤ 文档说明远程接入方式。

#### I.2 低成本补课小项

- [x] **MCP elicitation / sampling / 2026-07-28**：服务器反向请求 —— `elicitation/create`
      （接 TUI/console/Web 提问面板，对标 ask_user）与 `sampling/createMessage`（复用当前模型
      完成采样）；协议版本升级到 2026-07-28（分页发现/long-running 相关字段按需）；CIMD OAuth
      （Client ID Metadata Document）支持。Apps（UI 资源）本期先做资源读取透传，不做终端渲染。
- [x] **AI 自动审批**：config `autoReview`（+ `omni exec --approve-for-me` / TUI/Web 开关）——
      需要人工审批的操作先经一次轻量模型审阅（输入：工具名/参数/工作目录/权限档位/沙箱档位），
      返回 approve/deny + 理由；approve 按原档位放行、deny 回传模型；**不扩大沙箱/权限边界**，
      审阅失败回退人工审批。
- [x] **会话 pin / archive**：SessionMeta 增加 `pinned`/`archived` 字段；`/pin [id]`、`/archive
      [id]`、`/session archived`（列出归档 + 取消归档）；列表置顶 pin、归档默认隐藏；TUI/CLI/Web
      三端同步（Web 侧栏分组）。
- [x] **会话内 /cd**：`/cd [路径|-]` 运行中切换工作目录（无参显示当前）；复用 ToolContext.cwd
      贯穿全部工具与相对路径解析；TUI/CLI 支持，Web 仍走工作区切换。
- [x] **TUI Vim 键位**：输入框 Vim 模式（`/settings` 或 config `vimMode` 开关）——Esc 进
      normal、i/a/A/I 进 insert、h/j/k/l/w/b/e/0/$ 移动、x/dd/cc/dw/yy/p 基础编辑、
      u 撤销输入；状态栏/输入框光标区分 normal/insert；不影响非 Vim 用户。
- [x] **LSP 导航深化**：轻量 LSP 客户端（按需启动，探测 typescript-language-server /
      pyright / gopls 等）——`lsp` 工具支持 definition / hover / references / documentSymbol，
      窄上下文返回；无服务器时回退 search_code。
- [x] **会话内容脱敏**：持久化（JSONL `msg`/`wfile` 等行）与回放时对密钥形状文本做 redact
      （sk-*/Bearer/AKIA/私钥块/常见 token 字段），config `redactSecrets`（默认开）；展示层不
      破坏正常代码。
- [x] **BTW 旁问 `/btw [--keep] <问题>`**（对标 Claude Code `/btw`，第二百四十七次）：不打断主线
      任务的侧问——当前对话快照（最近 20 条纯文本，24K 字符上限）+ 问题的独立请求，配只读迷你
      工具循环（read_file / search_code / list_directory，最多 4 步，无写盘、不过审批）；转录不
      进 messages（答案不进历史）、不污染对话流（TUI/Web 走命令面板）；`--keep` 把 Q/A 作为
      `[旁问]` system 消息留在上下文并随会话落盘；CLI/TUI/Web 三端 + help 文案。
- [ ] **Windows 沙箱（AppContainer）**（实现受限：Node 层无原生模块，现状为文档 + fail-closed 语义 + 单测桩）：Win 平台受限令牌/AppContainer 包裹 run_command，
      不可用时按 `sandboxFailClosed` 语义处理；本机（macOS）无法真机验证，先做实现 +
      文档 + 单测桩，待 Windows CI 验证。

---

## 第三部分 持续演进 backlog（原 TODO.md）

> 调研时间：2026-08-17（第一轮）。覆盖主流 agent harness：Claude Code / OpenAI Codex CLI / opencode /
> Gemini CLI（现 Antigravity CLI）/ Qwen Code / Cursor / Aider / Cline / Roo Code / Kilo Code /
> Goose / OpenHands / GitHub Copilot CLI。
> 本部分维持为持续演进的 backlog；1.0 完成项已回填。✅ = 已完成基线（当前能力，不再重复做）。

## 一、生命周期自动化（Hooks）✅ 基线：9 事件 + JSON 协议 + matcher + 配置分层合并 + stderr 捕获 + 超时/失败降级放行（第一百三十二/三十三次）

- [x] **P0 Hooks 框架**（`src/hooks/index.ts`，第一百三十二次）：在生命周期事件上挂 shell 命令——
      `UserPromptSubmit`（返回 `updatedPrompt` 可改写 prompt）/ `PreToolUse`（工具调用前，
      **JSON 返回 `decision: block` 可硬拦截** + `updatedInput` 改写参数）/ `PostToolUse`（工具后，
      `hookSpecificOutput` 回传上下文字段，如 lint 结果）/ `Stop`（agent 准备结束，block 可要求继续修，
      `stop_hook_active` 只续一次防死循环）/ `Notification`（fire-and-forget 通知）。
      实现：loop 内工具调用点与回合结束点插入 hook 调度（PreToolUse 在安全闸门前、PostToolUse 在 execute 后、
      Stop 在正常结束点）；config `hooks` 字段（`{ "PreToolUse": [{ "matcher": "write_file", "command": "sh lint.sh" }] }`，
      matcher 通配 `*`/`read_*`/`*_file`）；终端回显 hook 输出（TUI 对话流 / console dim 行）；
      JSON 协议（stdin 喂入事件上下文、stdout 返回决策），超时（默认 60s）/命令失败/非 JSON → 降级放行。
      **场景**：编辑后自动 lint 回传模型自修复、拦截 `rm -rf`/`.env` 写入、会话结束通知。
- [x] **P1 hooks 事件补全 + 分层配置**（第一百三十三次）：新增 `SessionStart`（`sessionStartOutput` 注入首轮
      system 提示上下文）/ `SubagentStart` / `SubagentStop`（delegate 子代理生命周期，子代理内部工具调用也过
      Pre/PostToolUse）/ `PreCompact`（block 可跳过本次摘要压缩）；`hooks` 配置改**分层合并**（全局
      `~/.config/omni` + 项目 + 自定义逐层累加，同 matcher 后层优先）；hook `stderr` 捕获并与 stdout 一起回显。
- [x] **P1 内置安全护栏 enforcement 语义**（第一百三十三次）：官方 hook 示例集——`guard-env`（防 .env/密钥
      写入）/ `guard-dangerous`（防 `rm -rf /` 等破坏性命令）/ `guard-git-push`（防 git push），与内置
      permission 分级互补（规则强制、不依赖模型自觉）；`examples/hooks/README.md` 完整目录。

## 二、Headless 与 CI 集成（对标 `codex exec` / `claude -p`，把 omni 变成可组合 Unix 命令）✅ 基线：`omni exec` 非交互 + `--output-schema` 结构化校验 + `exec resume` 续跑 + CI 工作流模板 + `mcp-server` 子代理模式（第一百三十四次）

- [x] **P0 `omni exec "任务"` 非交互模式**（`src/exec.ts`，第一百三十四次）：现有单任务模式升级——stdout 只输出最终结果、
      stderr 流式进度；`--output-format text|json|stream-json`（json = 单对象含
      `result/cost_usd/duration_ms/num_turns/session_id`，stream-json = 每行一个事件 JSON，
      复用现有轨迹事件记录器 `events.ts` 的 ev 序列）；stdin 管道两种形态（裸 `-` = 全 prompt /
      prompt+stdin = 注入上下文，对标 codex）；`--max-turns` 上限（超出非零退出）；工具上限
      `--allowed-tools` 前置声明（不对应安全审批语义，纯工具过滤，复用 /plan 只读过滤）；
      exit code 语义（0 成功 / 非零失败，管道可 `&&`/`||` 分支）。
- [x] **P1 `--output-schema <json>` 结构化结果校验**（第一百三十四次）：最终回答强制符合 JSON Schema
      （无框架依赖子集校验器，支持 type/enum/properties/required/items/长度/范围/pattern +
      围栏与散文兜底提取），供下游 job 读取稳定字段（如 `{ "verdict": "safe" }`）。
- [x] **P1 headless 会话恢复**（第一百三十四次）：非交互跑一半续跑——`exec resume <id>` /
      `--resume`（复用现有会话 JSONL 恢复，session_id 不变、历史载入续写、无重复落盘）。
- [x] **P2 CI 集成示例与文档**（第一百三十四次）：GitHub Actions 工作流模板（`examples/ci/`）——
      只读 checkout + `omni exec` 修 CI 失败 → patch artifact → 独立 job 应用补丁开 PR
      （密钥不进入生成补丁的 job）。
- [x] **P1 `omni` 作为 MCP server 暴露**（`src/exec.ts` runMcpServer，第一百三十四次）：stdio JSON-RPC 暴露
      `omni_exec`/`omni_reply` 两个工具（启动会话/续会话），让 Claude Code、opencode 等外部
      harness 把 omni 当子代理用——复用 `tools/mcp.ts` 的 JSON-RPC 结构，请求串行 + isError 透传退出码。

## 三、记忆与上下文增强（✅ 基线：全局+项目级联、**嵌套 AGENTS.md**、/init 生成、autoMemory 去重合并、预载文件、摘要压缩、渐进披露、override、TTL、repo map、新工具）

- [x] **P0 记忆渐进披露**（第一百六十三次，Claude Code MEMORY.md 方案）：记忆/AGENTS.md 常驻
      索引，新增 `memory_search`（多关键词 AND + 按命中数排序）/ `memory_read`（按路径读完整记忆）
      工具按需读取详细条目（工具注入 trusted 环境）。
- [x] **P0 项目级会话自动写入**（第一百六十三次）：退出时提取本项目持久事实（构建命令/架构约定，
      `extractProjectMemory` 独立 LLM 请求）→ 生成**待提交片段** `.omni/memory-pending.md`
      （不直接改 git 跟踪的 AGENTS.md）；`/memory-apply` 命令确认后应用（追加项目根 AGENTS.md + 清片段）。
- [x] **P1 嵌套 AGENTS.md 与分层合并（核心）**（第一百五十八次）：从 cwd 向上**收集所有层级**
      的 AGENTS.md（git 根/home 边界、每目录一层），各生成一条 system 消息（独立 40KB 字节截断），
      注入顺序 `[外层 → … → 内层]`——内层贴近用户消息、权重最高（内层可覆盖/细化外层）。
- [x] **P1 AGENTS.override.md 覆盖层 + fallback 文件名**（第一百六十三次，Codex 方案）：
      每目录优先选 `AGENTS.override.md`（同目录覆盖 AGENTS.md）> `AGENTS.md` > fallback
      （`TEAM_GUIDE.md` / `GUIDE.md` 兜底）。
- [x] **P1 嵌套合计上限**（第一百六十三次）：`loadProjectMemory` 合计超 32KB
      （PROJECT_MEMORY_TOTAL_MAX_BYTES）时从最外层（权重最低）开始裁，保内层。
- [x] **P2 `/init` 支持子目录层级生成**（第一百六十三次）：`/init <子目录>` 生成局部层级
      AGENTS.md（复用快照/LLM 生成链路，写入目标子目录，嵌套记忆覆盖外层）。
- [x] **P2 `/status` 展示已加载的 AGENTS.md 清单**（第一百六十三次）：statusReport 新增
      memoryFiles（从 `[项目记忆` 前缀消息解析路径）逐层展示 + 全局记忆标记。
- [x] **P1 记忆 TTL 与过期**（第一百六十三次）：`## 会话记忆（日期）` 段落超 MEMORY_TTL_DAYS（90）
      天移入 `## 记忆归档（过期）` 段（`applyMemoryTTL` 纯函数；条目仍参与去重防重复学习）。
- [x] **P1 TodoWrite 任务清单工具**（第一百六十三次）：`todo_write` 工具——模型维护结构化 todo
      （in_progress/completed/pending），存 `runOpts.todoList`（会话级，/status 可查），
      执行返回进度摘要（共 N 项：完成/进行中/待办）。
- [x] **P1 WebFetch 内置工具**（第一百六十三次）：`web_fetch` 工具——Node 内置 fetch 抓取 URL →
      `htmlToText` 转纯文本（剥 script/style/标签、保留链接与代码块）→ 截断；域名允许列表可配
      （config `webFetchDomains`，缺省全部）。
- [x] **P1 代码库结构感知（repo map）**（第一百六十三次，Aider 轻量版）：`agent/repomap.ts` 正则
      提取函数/类/常量定义行生成紧凑符号地图（文件: 符号列表）注入首轮（config `repoMap` /
      `repoMapMaxSymbols`）；不引入 tree-sitter。
- [x] **P1 LSP 诊断反馈闭环**（第一百六十三次，opencode/Cline 轻量版）：`diagnose` 工具——探测
      项目 typecheck→lint→test 脚本并运行返回诊断摘要回传模型自修复（与 run_command 静默 typecheck
      互补；`detectCheckCommand` 纯函数）。
- [x] **P2 语义检索记忆**（第一百六十三次）：用关键词检索替代向量化——`memory_search` 多关键词
      AND + 命中数排序近似相关度（向量嵌入重投入后置）。

## 四、会话管理（✅ 基线：JSONL 落盘、--continue/-r/-l、/rename、/session、/compact、/resume、/trace、/export、/fork、/send）

- [x] **P1 会话 fork**（第一百六十二次）：`/fork` 从当前会话历史某点分叉独立新会话（原会话
      不丢）——`forkSession(sourceFile, splitIndex)` 复制前 N 条消息（脚手架过滤、新 id/时间戳、
      继承标题），TUI 列出 fork 点（`/fork` 无参展示序号摘要）· `/fork <N>` 直接分叉并自动切换；
      CLI/Web 同步支持（Web 只做文件级 fork，侧栏刷新可见）。
- [x] **P2 跨会话消息**（第一百六十二次）：`/send <会话id> <消息>` 向指定会话发消息取结果——
      `sendSessionMessage` 串行执行（保存当前上下文 → 载入目标会话 → 追加消息 → prepareContext +
      runAgent → 本轮新增落盘 → 恢复当前上下文）；结果以 `[跨会话响应：会话 <id>]` system 消息
      注入当前上下文（模型可见），对话流显示摘要；CLI/TUI 支持，Web 提示全局单运行限制。

## 五、恢复与撤销（✅ 基线：/undo /redo 快照栈、**/rewind 会话检查点**、/permission 分级、/diff --stat/--full /review、write_file diff 预览与确认审批）

- [x] **P0 会话检查点 /rewind**（第一百六十四次，Claude Code / Cursor checkpoints 同款；
      三模式见第二百四十四次）：
      每轮用户消息提交后把工作区「已跟踪且已修改」文件快照进 `.omni/checkpoints/<会话id>/<N>.json`
      （纯文件方案——不依赖 shadow git，无 git 目录也可用；排除 node_modules/dist/.env 等，
      单文件 1MB 上限）；`/rewind` 无参列出（用户消息摘要 + 时间 + 文件数）、`/rewind <N>` 预览、
      `/rewind <N> --code|--chat|--both [--yes]` 执行（三模式：仅代码/仅对话/双向，对话截断经
      `truncateSessionFile` 落盘同步，旧检查点无 `msgCount` 仅支持 `--code`）；快照持久化——
      **会话恢复后仍可 /rewind**；滚动上限 100 个/30 天（`pruneCheckpoints` 自动裁剪）。CLI/TUI/Web 三端。
- [x] **P1 检查点可视化**（第一百六十四次）：TUI/Web `/rewind` 列表每条附与当前工作区的
      差异统计（Δ +A −B 行，checkpointDiffStats 行级 LCS），一致时显示「与当前一致」。
- [x] **P2 diff 确认审批**（第一百六十四次）：write_file 需要审批的场景（safe 危险档/ask 全询问）
      在审批 reason 附变更统计（新增 N 行 / 修改 +A −B 行，数据源 = UndoStack 执行前快照，
      与工具卡片 diff 同源）；read 档位硬拒绝不变。
- [x] **P2 git 集成深化**（第一百六十四次）：config `autoCommit` 开启后每轮对话结束自动
      `git add -A && git commit`（消息 = 本轮用户消息摘要；非 git/无改动静默跳过）；
      `/diff --stat`（只看统计摘要）/ `--full`（不截断）三端支持。

## 六、子代理与编排（✅ 基线：delegate 隔离上下文小循环、共用安全闸、计划模式只读、worktree 隔离、web 排队跨会话消息）

- [x] **P1 子代理嵌套 + 技能预载**（第一百三十五次）：`.agents/subagents/*.md` frontmatter 定义
      （name/description/model/permission/tools/skills/maxSteps），per-agent 模型/权限/工具白名单，
      delegate `agent` 参数按名加载、`skills` 注入 SKILL.md 全文；嵌套委托（深度上限 5，父链传导）。
- [x] **P1 子代理进度可视化**（第一百三十五次）：`SubagentEvent` 轨迹事件（start/step/end + step 带
      当前动作工具名）+ foldTrace 嵌套树行（缩进 + ✓ 步数 + 耗时 + 结果摘要）；TUI delegate 卡片复用
      tool 卡片（运行中 `子代理 X · ⠋ run_command 3/10`、收起态命令行 + `✓ N 步 · 结果首行`），
      /trace 账本展示嵌套树；/agents 命令列出已发现定义 + `/agents <name>` 展开查看角色全文。
- [x] **P1 模型路由：architect/editor 双模型**（第一百三十五次）：config `architect`/`editor` 字段——
      `/plan` 计划模式自动用 architect（强模型）、执行阶段用 editor（轻模型）；缺省回退当前模型。
- [x] **P2 动态工作流轻量版**（第一百三十五次）：`/orchestrate` 固定 pipeline——fan-out 并行 delegate
      （默认 3 worker）→ 汇总器 → 对抗审查（adversarial review），暂不支持模型写 JS 脚本。
- [x] **P2 agent teams / 多会话并行协调**（Claude Code）→ **已落地**：轻量版 web `/send` 排队
      （第一百六十四次）+ 完整版共享任务看板 / SendMessage / 并发预算 / `/team` 树形面板
      （第一百七十八次，见第二部分 I 节）。
- [x] **P2 Watch 模式** → 见第十二节（`omni watch` 已落地）。
- [x] **P2 /loop 循环任务 + /goal 硬性完成要求**（第一百三十五次）：`/loop` 命令循环执行任务直至
      验收标准满足（内置目标循环模块：执行 → 校验满足 → 不满足带反馈继续），含迭代日志输出。

## 七、模型与多端点（✅ 基线：providers 多端点、/model 切换与添加、/variants 思考级别与命名 variants、持久化、**fallback 回退链**）

> 2026-08-22 需求修订（参考 opencode V2 providers / models.dev 目录设计）：
> 支持一个 baseURL 挂多个模型、每个模型带自己的 variants 与元数据
> （上下文/输出上限、输入输出类型数组等）；并按现状盘点出待优化项。

### 7.1 配置模型重构（provider 分组 + 模型元数据）

- [x] **P0 Provider 分组**（对标 opencode `providers`，第一百六十五次）：
      现状（修订前）`models` 是以「模型名」为 key 的扁平表
      （`{ 模型名: { baseURL?, apiKey?, userAgent?, reasoningEffort?… } }`）——同一模型下挂 N 个
      模型要么重复写 N 遍端点字段，要么全部挤在顶层唯一 baseURL 回退上，
      **无法表达「一个网关 + 一组模型」**。新增 `providers` 分组（第一百六十九次起
      **扁平 `models` 与顶层 baseURL/apiKey/userAgent 解析已移除**，providers 为唯一格式）：

      ```jsonc
      {
        "providers": {
          "bigmodel": {
            "baseURL": "https://open.bigmodel.cn/api/paas/v4",
            "apiKey": "{env:GLM_KEY}",   // provider 级共享凭据；支持 {env:VAR} 引用
            "userAgent": "...",
            "headers": {},               // 可选：provider 级请求头
            "models": {
              "glm-4-flash": {},         // 只写差异字段（缺省继承 provider 级）
              "glm-4-plus": {}
            }
          }
        }
      }
      ```

      解析顺序 = provider 级 → model 级逐字段覆盖；`/model` 面板按 `provider/model`
      展示与切换（`providerID` 不含 `/`，`modelID` 可含 `/`，opencode 同规则）；
      createClient 按 provider 复用缓存（同组多模型共享一个客户端实例）。
- [x] **P0 模型元数据**（第一百六十五次）：limit·modalities·capabilities·apiModel·displayName·disabled + 兜底假设 + 消费点 max_tokens·压缩占比·多模态校验（工具结果缩放未做——可选兜底项）（每个模型自己的参数画像，
      对标 opencode model 条目的 limit/modalities/capabilities）：
      - `limit: { context, output }`——输入上限（上下文窗口）/ 输出 max（token 数）；
      - `modalities: { input: [...], output: [...] }`——**输入/输出类型数组**
        （text / image / pdf / audio；vision 模型标 image，纯文本模型只 text）；
      - `capabilities`：tools（工具调用）/ reasoning（思考输出）/ temperature 等能力标记；
      - `modelID` 别名（目录友好名 ≠ 发给 API 的真实模型名）、`disabled` 隐藏不出现在
        /model 列表；
      - **未声明时的兜底假设**（opencode 方案）：tools ✓ · input ["text","image"] ·
        output ["text"] · context 200K / output 32K——显式声明覆盖兜底。
      下游消费点：① 请求带 `max_tokens ≤ limit.output`（当前从不设置，长回答可能被网关默认值截断）；
      ② summarizeContext 从「消息数阈值」升级为按 context 窗口占比触发；
      ③ 工具结果 8000 字符固定截断可按模型预算缩放；
      ④ 多模态前置校验（用户消息含图片而该模型 input 无 image → 明确提示而非网关侧报错）。
- [x] **P1 命名 variants 叠加层**（第一百六十五次）：{id, reasoningEffort?, body?, headers?} + /variants 面板 + 未知报错 + 字符串兼容 + 持久化（对标 opencode custom variants）：
      现状 variants 只有 reasoning_effort 一个维度（`reasoningEffortOptions` 字符串数组 +
      `reasoningEffort` 当前值）；升级为 `{ id, settings?, body?, headers? }` 命名叠加层——
      deep-merge 到该模型的请求配置上（例：`fast` = effort low；`deep` = effort high +
      summary auto + 更大 token budget），/variants 面板列命名 variant、选中即叠加生效；
      **未知 variant 报错而非静默回落基础模型**（opencode 语义）；现有字符串形式保留为简写。

### 7.2 现状盘点：模型与多端点待优化项

- [x] **P0 fallback 模型回退链**（第一百六十四次，Claude Code fallbackModel 同款）：
      config `fallbackModels: []`（最多 3 级按序回退；条目为 providers 分组模型名）——主模型
      可重试失败（429 限流 / 超时 / 5xx 网关 / 网络错误；401/400 配置问题不浪费回退）
      自动切换备用端点重试本轮，提示「已回退到 X」（meta 行）；本轮内后续请求继续用
      备用端点（activeClient），下一回合从主模型重新开始。三端 Output 均有回退提示。
- [x] **P1 architect/editor 跨端点路由**（第一百六十五次）：resolveModelRoute 按名反查 + getClient 缓存 + loop 每步重算：现状 loop 只在同一 client 上换模型名
      （`routedModel`；config 注释明说「不同端点的 architect/editor 需配 models 表，
      MVP 不做跨端点路由」）——architect 与 editor 配在不同网关时不生效。
      基于 provider 分组解析出 per-model 端点，路由时同步切换/复用对应 client
      （ModelRuntime 已支持重建，缺的是按模型名反查端点的解析层）。
- [x] **P1 模型发现与列表增强**（第一百六十五次）：/model fetch 三端 + 面板元数据标签 + {env:VAR} 引用——启动自动发现保持按需命令形态：a) `/model add` 与启动时可选拉取网关 `GET /v1/models`
      自动补全可用模型（OpenAI 兼容协议通用能力；对标 opencode 对 Ollama/LM Studio/vLLM
      的后台自动发现）；b) /model 面板与 Web 设置面板的模型下拉展示显示名 + 上下文窗口/
      输出上限（来自元数据，当前只有裸模型名）；c) `{env:VAR}` 引用统一替换——密钥不进
      配置文件（现状只有顶层 OMNI_API_KEY 环境变量一条路，models 表里只能明文）。
- [x] **P2 能力驱动的请求构建**（第一百六十五次）：capabilities.reasoning/tools 事前决定是否携带参数 + compatibility.reasoningField 自定义 reasoning 字段名：`reasoning_effort` / `stream_options` 等参数目前靠
      「请求失败静默重试不带」探测（每次换不兼容网关都白付一轮失败往返）；有了
      capabilities 元数据后事前决定是否携带。兼容性字段 `compatibility.reasoningField`
      （DeepSeek 系 `reasoning_content` 已内置识别，其余字段名可配置扩展，对标 opencode）。
- [x] **P2 多模型对比 eval**（第一百六十四次）：`npm run eval -- --compare modelA,modelB`
      ——同一组任务各模型跑一遍（-m 覆盖配置），终端对比表（完成率 + 总耗时）+
      `eval-compare.json` 报告落盘。

## 八、MCP 增强（✅ 基线：tools 协议、stdio/streamable-HTTP 双传输、/mcp 列表/资源/提示词/增删/登录、instructions 注入、per-tool 审批、OAuth、**GET 通知流订阅**、tool annotations、registry 一键装）

- [x] **P1 MCP Resources 协议**（第一百五十九次）：`resources/list` / `resources/read`——外部数据流/文件
      按需读取进上下文（不只工具调用）；server 声明时注册 `<server>_read_resource` 辅助工具。
- [x] **P1 MCP Prompts 协议**（第一百五十九次）：`prompts/list` / `prompts/get`——可复用提示词模板；
      声明时注册 `<server>_get_prompt` 辅助工具，`/mcp prompts` / `/mcp get` 查看。
- [x] **P1 server instructions**（第一百五十九次）：MCP 初始化时读取 `instructions` 字段注入系统提示
      （跨工具约束/限流指引，2048 字符截断，多条叠放）。
- [x] **P1 per-tool 审批模式**（第一百五十九次）：server 级 `enabledTools`/`disabledTools` 白黑名单 +
      `defaultToolsApprovalMode`（auto/prompt/writes/approve）——烘焙到 Tool.approvalMode，
      对接现有 Safety 闸门分级（gateTool 重构 + applyApprovalMode 纯函数）。
- [x] **P2 运行时 add/remove MCP 服务器**（第一百五十九次）：`/mcp add <名> <command|--url> [--approval]
      [--enabled-tools] [--disabled-tools]` / `/mcp remove <名>`——不重启增删服务器并持久化配置。
- [x] **P2 streamable HTTP + OAuth**（第一百五十九次）：McpTransport 传输抽象——stdio 与 streamable HTTP
      （POST JSON + SSE 响应 + Mcp-Session-Id + 自定义 headers）；OAuth 登录（`/mcp login`，RFC 8414
      discovery + 授权码 PKCE + token 持久化 ~/.config/omni/mcp-oauth.json）。
- [x] **P2 streamable HTTP 服务器通知流**（第一百六十四次）：GET 长连接（SSE）接收服务器
      主动推送的 JSON-RPC 通知（resources 变更等）——HttpTransport.subscribeNotifications：
      断线自动重连（指数退避封顶 30s）、405 安静放弃（协议允许）、close 终止；OMNI_DEBUG
      下打印通知内容（消费动作按需接入）。

## 九、安全与信任（✅ 基线：permission 四档分级、审批卡片/队列、审计日志、危险命令正则（内置+扩展）、工作区信任、OS 级沙箱 + 网络过滤代理 + 凭据 masking + fail-closed）

- [x] **P0 hooks 化 enforcement**（见第一节：PreToolUse block 是「规则」与「保证」的分界线，
      Claude Code 明确推荐 hook 而非 prompt 指令；第一百三十三次已随第一节 P1 落地
      `guard-env` / `guard-dangerous` / `guard-git-push` 示例集）。
- [x] **P1 工作区信任（workspace trust）**（第一百六十次）：首次进入未信任目录时提示信任
      （TUI 审批卡片 / console readline；无 UI = fail-safe 只读）；信任清单持久化
      `~/.config/omni/trusted-workspaces.json`（父目录继承）；未信任 = 只读（read 档位，
      `/permission` 无法提升）+ 跳过项目级 hooks/skills/子代理定义/项目记忆（防仓库注入
      恶意配置）。
- [x] **P1 危险命令正则库扩充与可配置**（第一百六十次）：内置清单扩充（git reset --hard /
      git clean -f / chmod -R 777 / curl | sh / sudo 危险操作）+ config `dangerousPatterns`
      用户/项目级扩展列表，配合 hooks matcher。
- [x] **P2 OS 级沙箱**（第一百六十次，Codex sandbox 对标）：config `sandbox` 档位
      read-only / workspace-write / danger-full-access——macOS `sandbox-exec`（Seatbelt profile：
      deny 写/网络）、Linux `bwrap`（--ro-bind + --unshare-net）包裹 run_command；平台不支持
      降级执行 + 提示（fail-open）。
- [x] **P2 沙箱细化**（第一百六十四次）：Linux 无 bwrap 时回退 `firejail`
      （--net=none 断网 + --private 工作目录 + --read-only=/ 只读）；config
      `sandboxWritePaths`（workspace-write 白名单：额外允许写的绝对路径——macOS 追加
      subpath allow / bwrap 追加 --bind / firejail 追加 --whitelist）。Windows 沙箱
      （AppContainer）仍不支持（降级提示不变——重投入项后置）。

## 十、技能系统（✅ 基线：SKILL.md 发现（项目+全局）、frontmatter 扩展、skill 工具按需加载、/skill find/add/show/validate、安装即时生效、渐进披露）

- [x] **P1 技能安装后本会话即时生效**（第一百六十一次）：`/skill add` 完成后重新 discover +
      `refreshSkillInjections(messages, skills)` 刷新注入清单（替换/追加到会话消息首部）——
      模型本会话即可用 skill 工具加载新技能。
- [x] **P1 技能 frontmatter 扩展**（第一百六十一次，Claude Code Agent Skills 标准扩展）：
      `disable-model-invocation`（仅手动触发，不进自动清单）/ `user-invocable` /
      `context: fork`（技能在子代理上下文运行，结果回传——`createSkillTool` 经 delegate 执行，
      无 delegate 降级）/ `agent` / `background`——对齐 agentskills.io 开放标准
      （跨 Claude Code/Qwen/opencode 生态）。
- [x] **P2 技能市场/分享渠道**（第一百六十一次）：`/skill add --global`（`globalSkillDir()`
      提示复制到 `~/.config/omni/skills/`）+ 列表展示来源标记（全局/仅手动/子代理/来源）。
- [x] **P2 技能清单渐进披露**（第一百六十一次）：`skillMessage` 最多列 15 条 + 「还有 N 个未列出
      （/skill 查看全部；模型可直接尝试调用未列出的技能名）」；`/skill` 列表命令展示全部不截断。
- [x] **P2 清单按关键词/分类注入**（第一百六十四次）：技能超过 15 条截断时按**任务相关性
      排序**注入（skillRelevance：name/description 命中任务关键词数排序，同分保持原序）——
      模型先看到最相关的技能；任务文本 = 最近一条用户消息。

## 十一、评测与基准（✅ 基线：mock 离线 eval 可进 CI、**headless eval 结构化输出**、真实 API 手动 eval、多模型对比、/model 多端点、成本效率报告）

- [x] **P1 headless eval 自动化**（第一百六十四次）：`scripts/eval/run-headless-eval.ts`
      ——用 `omni exec --output-format json` 跑任务组，直接消费结构化结果
      （result/num_turns/session_id/exit_code 断言）；mock 离线确定性（默认）/ --real
      真实 API；报告落盘 eval-report.json（headless 标记）。CI 定时评测已铺路。
- [ ] **P2 Terminal-Bench / SWE-bench 接入**：社区基准套件（重投入，容器化环境，OpenHands
      提供 Docker 沙箱参考）。
- [x] **P2 多模型对比运行**：见第七节 `--compare`。

## 十二、其他

- [x] **P2 ACP（Agent Client Protocol）支持**（第一百六十四次）：`omni acp`——stdio JSON-RPC
      端点（initialize / session/new / session/prompt / session/cancel），会话复用 JSONL
      持久化；Zed/编辑器生态可把 omni 当 agent 后端。
- [x] **P2 Watch 模式**（第一百六十四次，Aider AI!/AI? 注释监听）：`omni watch`——fs.watch
      递归监听工作区（排除 node_modules/.git/dist 等），检测到「AI! 任务」注释触发执行并删行、
      「AI? 问题」触发问答并把答案写回为下一行注释；去抖聚合 + 执行期停监听防自触发。
- [x] **P2 会话标题本地化**（第一百六十四次）：标题语言跟随界面语言（config language）——
      中文会话出中文标题、英文会话出英文标题（titleSystemPrompt 按语言选择；TUI/Web 双端接线）。
- [x] **P2 配置 profile 档案**（第一百六十四次，Codex profiles）：config `profiles` 字段
      （{ 档案名: { 部分配置字段 } }）+ `--profile <名>` / OMNI_PROFILE 环境变量——
      档案字段覆盖合并到层叠配置之上（项目/自定义之后、环境变量之前）；未知名报错列可用名单。
- [x] **P2 迁移工具**（第一百六十四次，Codex 支持导入 Claude Code 配置）：`omni import`——
      CLAUDE.md → AGENTS.md、.claude/skills/ → .agents/skills/（目录复制）、
      .claude/agents/*.md → .agents/subagents/（frontmatter 转换）、settings.json deny
      规则 → dangerousPatterns 建议（只提示）；**只增不改**（目标已存在一律跳过）。
