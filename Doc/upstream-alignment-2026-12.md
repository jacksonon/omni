# 2026-12 上游对齐审计：Codex / OpenCode

> 审计日期：2026-12-15～16
> 基线：
> - **Codex**：稳定版 `codex-cli 0.177.4`（2026-12-12 发布），并对照 `openai/codex` `main` `51be6bf`（2026-12-15）。
> - **OpenCode**：`sst/opencode`（`anomalyco/opencode`）`v2.5.1`（2026-12-09 发布），本机 `opencode v2.5.1`。
> - **Omni**：`main` `34b7f51` 为审计起点；所有条目以当前源码与可运行验证为准，不把计划当完成。
>
> 方法：三个独立只读审计分别覆盖 Codex、OpenCode 与 Omni 跨端现状，再按“用户价值 / 实现成本 / 对现有架构的契合度”收敛。以下记录同时作为后续 goal 迭代的防重复清单。

## 一、已对齐或明确不做（避免重复劳动）

| 能力 | 现状与结论 |
|---|---|
| 基础会话/上下文/检查点 | Omni 已有 `/session`、`/resume`、`/fork`、`/pin`、`/archive`、`/unarchive`、`/rename`、`/rewind`（code/chat/both）、`/undo`、`/redo`；无需再造一套回退系统。 |
| 运行中 queue / steer | TUI、Web、mini 已有排队/打断与本地队列编辑；下一步应做服务端持久 inbox / Stash，而不是重做基础 UI。 |
| 输入与多模态 | 多行自适应输入、`@` 文件提及、文本 bracketed paste、Vim、外部编辑器、路径式图片附件（4 张 × 8MB）已存在；缺的是剪贴板图片读取与终端内联预览。 |
| 模型与 Provider 底座 | `providers` 多端点、模型能力快照、命名 variants、思考级别、Web Provider 编辑器已存在；缺的是选择器体验（搜索/收藏/最近/版本折叠/与 variant 联动）。 |
| Web 快捷键 | Web 已有可录制快捷键、冲突检测、速查表与 localStorage 持久化；缺的是统一“搜索一切”面板与 TUI 侧可配置 keymap。 |
| MCP 主干 | tools/resources/prompts/instructions、HTTP/OAuth、elicitation/sampling、分页发现已具备；不重搭协议层。 |
| 共享 Server / 远程 | broker、工作区子进程、SSE、远程代理、Web 鉴权/隧道/配对、Electron 壳均已存在；后续只补队列持久化、通知/未读等增量。 |
| 鼠标拖选复制与 toast | TUI 已有字符级拖选、OSC52 + 平台工具回退与 toast；Batch 1 已补 `/copy` 目标选择（TUI/CLI/mini 共用提取规则）；仍缺键盘选择/全文查找/Markdown·HTML 语义复制。 |
| 子代理 worktree | `delegate` 已支持 worktree/cleanup；缺的是主会话级 managed worktree（`--worktree`/恢复/清理）。 |
| OpenCode session sharing | OpenCode v2.5.1 已移除 sharing（keymap 中标记 deprecated/removed）；Omni 不应新增分享链接功能。 |
| Token 速率口径 | Omni `src/output/token-rate.ts` 已按 OpenCode request-time 口径实现；无需改动。 |

## 二、优先级矩阵（基于 2026-12 上游源码）

| 优先级 | 差距 | 上游证据 | Omni 当前缺口 | 计划 |
|---|---|---|---|---|
| P0 | **TUI 全局命令面板 + 可配置 Keymap/Leader** | OpenCode TUI `Ctrl+P` `dialogs/palette.rs`、`ui/src/keymap/*`；Codex `tui/src/keymap.rs`、`keymap_setup/*`、`/keymap` | Batch 1 已交付 `Ctrl+P` 可搜索命令面板；仍只有固定 `Ctrl+X` 映射，无上下文 keymap/chord/冲突校验/捕获 UI | 后续接入 `tui.keymap`、`/keymap` 与配置热更新，保留现有 Ctrl+X 默认绑定。 |
| P0 | **Web 统一搜索/命令面板** | OpenCode App `Search everything`（命令/会话/文件/设置）；Home search 跨 server | Batch 1 已将 Cmd+K 升级为统一面板并补齐已验证命令目录；文件/设置/异步防竞态通过真实 Electron DOM 探针 | 已交付；后续可接“最近/收藏动作”与跨 server 搜索。 |
| P0 | **复制目标与命令一致性** | Codex `/copy` picker（整条回复/代码块/引用，`chatwidget/copy_picker.rs`、`markdown.rs:extract_copy_targets`）；OpenCode session actions copy transcript | Batch 1 已交付共享 copy-target、TUI/CLI/mini `/copy` 选择器与参数、CLI `/thinking`，并补齐 TUI 本地 `/pwd` `/warnings` `/rollout` `/recap` `/stop` 及 Web `/recap` | 已交付；后续仅补语义 Markdown/HTML 复制与真实剪贴板确认状态。 |
| P1 | **Statusline 与终端标题配置化** | Codex `tui.status_line`、`status_line_setup.rs`、`terminal_title`（activity / thread-name / project-name，运行/待审批状态） | Omni footer 固定布局；config 虽有 `statusline` 字段但 TUI 未消费；标题只在 rename/resume 时更新 | 后续实现有序 item、开关/排序/实时预览、无彩色/窄屏、动态标题与退出恢复。 |
| P1 | **Transcript 查找、键盘选择与语义化复制** | Codex `find_transcript` / `select_transcript` / `copy` / `toggle_raw_output`、`transcript_view/*`、`markdown_copy.rs` | 只有鼠标拖选 + 纯文本复制；无全文查找、键盘选区、Markdown/HTML 语义复制、raw 模式 | 后续新增转录 overlay/search/select，保留现有鼠标路径并区分 native 确认与 OSC52 未确认。 |
| P1 | **TUI 剪贴板图片粘贴与内联预览** | Codex `clipboard_paste.rs` + `clipboard_paste/*` + `transcript_image.rs` | 仅 `-i`/`@path` 路径附件与 Web 上传；TUI/mini 不能直接粘贴剪贴板图片 | 后续按平台实现剪贴板图片暂存、提交前预览/删除、与既有 4×8MB 预检统一。 |
| P1 | **TUI 模型/Provider Picker 体验** | OpenCode `tui/dialogs/model.rs`：搜索 `provider/model`、收藏、最近、免费、版本折叠、事实行、variant 联动 | TUI `openModelMenu` 为固定列表；无搜索/收藏/最近/版本折叠 | 后续先做纯搜索/分组/最近/收藏，再接 variant 同选与未连接引导。 |
| P1 | **主题系统与即时预览** | OpenCode `tui/ui/src/theme/*`、`dialogs/theme_list.rs`：内置/自定义/终端主题、搜索/高亮即预览、Enter 持久化、Esc 还原 | 只有 system/light/dark 三套固定色板 | 后续在现有语义 token 上增加命名主题/自定义主题与预览式选择器，并同步 Web。 |
| P1 | **服务端持久队列 + Prompt Stash + Take Back** | OpenCode `session/input_inbox`、`dialogs/queued.rs`、`prompt/stash.rs` | 队列仅在客户端内存；断线/切端/重启丢失 | 后续扩展 broker 协议与会话存储，双客户端消费一次、搜索/转 steer/取回输入框/跨会话 Stash。 |
| P2 | **多决策审批与多问题工作流** | Codex `approval_overlay`（排队、session 授权、全屏）、`request_user_input`/`async_questions` | 审批仅 boolean；`ask_user` 一次一题 | 高安全价值但跨 safety/server/多端，独立专项实施。 |
| P2 | **会话导出/导入与消息级 fork** | OpenCode `dialogs/export.rs`（MD/JSON、项目/临时、thinking/tools/sanitize）、`dialogs/fork.rs`（消息边界 + 恢复草稿） | `/export` 仅 MD 落 `.omni/`；`/fork <N>` 仅按消息前缀 | 后续扩 JSON/选项、Web 下载、按用户消息边界 fork 并回填 prompt。 |
| P2 | **主会话 managed worktree** | Codex 0.177.4 `--worktree`、`worktree_startup.rs`、`worktree_browser.rs` | 仅 delegate worktree 隔离与 Web API | 后续实现主会话创建/绑定/恢复/清理与失败恢复，不复用子代理清理策略。 |
| P2 | **系统通知分类/声音/未读与任务栏徽标** | OpenCode attention/notifications coordinator、desktop taskbar badge；Codex 状态标题 | 仅总开关通知与简单去重；无分类/声音/跨窗口未读 | 后续按 agent/permission/question/error 分层，先做跨窗口去重与未读状态。 |
| P2 | **可执行插件运行时 / 自定义命令** | OpenCode code plugin host/lifecycle/UI plugin；自定义 command/agent/skill | 声明式 `plugin.json` 打包 skills/agents/hooks/MCP | 后续先做用户自定义命令发现与统一命令目录，再评估可执行插件沙箱。 |
| P2 | **Automations 定时/事件任务** | OpenCode `core/src/automation.ts`、TUI/App automations 管理 | 仅有 `omni watch` 文件监听与轮询 | 高成本，排在队列/主题/转录之后。 |

## 三、本轮（Batch 1）已实现与验证

> 实现基于审计起点 `34b7f51`；工作区改动尚未提交/推送。所有以下项目均以当前代码与验证命令为准。

- [x] **TUI 全局命令面板（Ctrl+P）**：`src/tui/palette.ts` + `commands.ts` 从 `TUI_COMMANDS` 单一事实源派生，支持名称/别名/中英描述模糊搜索、相关性排序、分组徽标与窗口滚动；↑↓/PgUp/PgDn/Enter/Esc/Ctrl+U/Backspace 全量消费，再次 Ctrl+P/Esc 关闭并保留草稿与焦点；复用 `menuOverlay`，纳入模态/鼠标优先级与旧 cell 清理；选中命令走同一 `runCommand`，共享 Server 转发、运行中延迟命令排队、`/exit` 信号均已接线。
- [x] **Web `Cmd+K` 统一“搜索一切”**：保留 `#session-switch-modal`/`#sw-search`/`#sw-list` 与原有函数契约；统一分组检索会话、斜杠命令、工作区文件与设置面板；文件搜索防抖并带请求序号 + `AbortController`，搜索中按 Enter 不误发；选中文件只在光标处插入 `@path ` 草稿，需参数命令预填 `/name `，无匹配 Enter 仍新建并发送；新增 group/badge/active/status 样式与 ARIA。
- [x] **Web 命令目录与本地命令**：补入经核对的 `/team` `/usage` `/fork` `/pin` `/archive` `/unarchive` `/send` `/memory-apply` `/copy` `/pwd` `/stop` `/recap` `/warnings` `/rollout` `/hooks` `/skills` `/plugin` `/plugins` `/auto` `/cd` `/vim` `/help` `/models`，同步进入输入补全与 `SHORTCUT_FEATURES` 可绑定命令目录；`/copy` `/pwd` `/stop` 为前端本地能力，不被转发到服务端。
- [x] **共享复制目标**：新增 `src/agent/copy-targets.ts`（9 项单测）提取整条回复、```` ``` ````/`~~~` fenced code（3+ 长度、语言首 token、CRLF、未闭合 fence）与 quote（嵌套/连续/Unicode），并供 TUI 与 CLI/mini 共用。
- [x] **TUI `/copy` 与本地命令**：`/copy` 在共享模式仍于本地终端复制；无参在多目标时打开 `TuiMenu` 选择器（整条回复/代码块/引用 + 字符数），Esc 不触碰剪贴板；支持 `/copy all|list|code [N]|quote [N]`；`Ctrl+X y` 绑定 `/copy`。新增 `/pwd` `/warnings` `/rollout` `/recap` `/stop`（运行中 `/stop` 取消当前回合；共享模式保持远端转发）。`/recap` 本地只读输出、共享模式转发服务端。
- [x] **CLI/mini `/copy` 与 `/thinking`**：TTY 多目标使用现有 `pickMenu`（Esc 不覆盖剪贴板），非 TTY 无参保持直接复制整条回复，参数与越界提示与 TUI 一致；`/thinking [on|off]` 会话级切换 `MiniOutput`/`ConsoleOutput` 思考显示，仍落盘 `.omni/last-thinking.md`。
- [x] **Web `/recap`**：`src/web/server.ts` 按当前 client/model/messages 调 `recapConversation` 逐行返回只读摘要（无客户端/无内容/失败清晰提示），`probe-web.ts` 断言摘要返回、历史不变、空会话与生成失败分支；`web/app.js` 同步 `/recap` 补全。
- [x] **文档与资源同步**：`npm run web:sync` 更新 `src/web/assets.ts`；同步 `AGENTS.md`、`Doc/tui-architecture.md`、`Doc/evolution-log.md`、本文件。

### 本轮验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 152/152（单进程运行；并行跑多套测试时曾出现一次 Node test runner IPC 瞬时失败，复跑通过） |
| `npm run tui:snapshot` | ✓ 53 场景（含 Ctrl+P 面板与 `/copy`/本地命令场景） |
| `bun run scripts/probe-tui-interactions.ts` | ✓ |
| `bun run scripts/probe-tui-model-menu.ts` | ✓ |
| `bun run scripts/probe-tui-palette.ts` | ✓（打开过滤、草稿隔离、Esc/Ctrl+P、键鼠、窄屏/resize、优先级、共享转发、排队、退出） |
| `bun run scripts/probe-tui-copy.ts` | ✓（选择器/键鼠/Esc/草稿/参数/共享本地复制/远端 `/stop`·`/recap` 转发） |
| `node scripts/probe-web-ui.cjs` | ✓ 46 checks（统一面板、文件竞态、草稿/光标、设置直达、无匹配新建、本地命令、快捷键目录） |
| `npm run probe:web` | ✓（含 F8–F11 `/recap`） |
| `npm run probe:bot` | ✓ 21 项 |
| `npm run test:desktop` | ✓ 27/27 |
| `git diff --check` | ✓ |

**验证边界**：TUI 复制探针通过注入 `state.copyText` 验证调用内容，Web 探针使用隔离 Electron DOM 与 mock API；本轮未在真实操作系统剪贴板/真浏览器窗口做人工目检，也尚未提交或推送。

## 四、下一批（建议顺序）

1. **TUI Statusline + Terminal Title**：消费已有 `statusline`/`statuslineAlign` 配置，做有序 item、开关/排序/实时预览与持久化；运行中/待审批标题（activity / thread-name / project-name）及退出恢复；保留窄屏/亮暗/无彩色。
2. **TUI Keymap**：`tui.keymap` 配置（prefix/上下文/显式解绑/冲突校验）+ `/keymap` 捕获面板，兼容现有 `Ctrl+X` 默认绑定与 `Ctrl+P`。
3. **Transcript 查找、键盘选择与语义化复制**：全文搜索/匹配跳转、键盘选区、Markdown/HTML 语义复制、raw 模式；保留现有鼠标拖选与 OSC52 路径，区分 native 确认与未确认。
4. **模型 Picker**：搜索 `provider/model`、最近/收藏、Provider 分组、版本折叠、variant 联动；同步 TUI 与 Web 弹层。
5. **服务端持久队列 / Prompt Stash**：broker 协议与会话存储先落地，再接 TUI/Web/mini，保证双客户端只消费一次、断线续队列、Take Back 不覆盖草稿与跨会话 Stash。
6. **后续专项**：TUI 剪贴板图片读取/内联预览、多决策审批与多问题工作流、会话导出 MD/JSON 与消息级 fork、managed worktree、主题即时预览、通知分类/未读、自定义命令/可执行插件、Automations。
