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

## 四、Batch 2（2026-12-26）：直接对照三份开源源码复刻

> 按用户要求直接拉取上游源码作基准（临时目录，不入库）：
> - **Codex**：`openai/codex` `main` `2c3aa99`（`codex-rs/tui/src/transcript_view/search.rs`、`pager_overlay/transcript.rs`、`keymap/bindings.rs`、`approval` 交互）
> - **OpenCode**：`sst/opencode` `main` `7494995`（`packages/tui/src/config/keybind.ts`、`context/keymap.tsx`、`component/dialog-model.tsx`、`routes/session/find-view.tsx`）
> - **DeepSeek**：`deepseek-ai/chat-demo` `main`（`ChatInput.tsx` 深度思考/智能搜索开关、`AssistantMessage.tsx`/`UserMessage.tsx` 重新生成与编辑、`ReplyArea.tsx`/`view.ts` 思考标题、`sessionGroups.ts` 时间分组）

- [x] **mini（Codex 对等）— 转录展开视图查找 + raw 输出**：`src/cli/mini-expand.ts` 增加 SearchMode `editing/reading`（F3 / Ctrl+F 开始，增量大小写不敏感匹配、反色当前项/下划线其余项、Ctrl+N/Ctrl+P 上下匹配、Enter 接受进入阅读态、Esc 取消/清除）、Alt+R（兼容 Ctrl+R）raw 输出切换；纯函数 `findMiniMatches` / `highlightMiniRow`，测试见 `src/cli/mini-expand.test.ts`。
- [x] **mini（Codex 对等）— 审批「拒绝并说明…」反馈**：`ApprovalResponse` 支持 `{ allow:false, feedback }`（`src/safety/index.ts`），`Safety.gate` 把反馈拼入拒绝原因回传模型；mini 审批菜单新增第 4 项（↓ 选择后输入一行指导，空输入 = 普通拒绝），共享 Server/Web 审批协议透传 `feedback`（`src/server/client.ts`、`src/web/server.ts`）；PTY 回归 `scripts/feature-tests/mini-approval-feedback-pty.py` 与单测 `src/approval-feedback.test.ts`。
- [x] **TUI（OpenCode 对等）— 可配置 Keymap / Leader**：`src/tui/keymap.ts` 纯模块解析 `keybinds` / `leader.timeout`（`<leader>` 前缀、逗号多绑定、`false`/`"none"` 解绑、冲突校验、timed leader 默认 2000ms），默认保留既有 Ctrl+X 前缀快捷键与 `Ctrl+P/Ctrl+Shift+P/Super+K`；新增 `/keymap` 面板（选择动作 → 按键捕获、Backspace 解绑、Esc 取消、撞键拒绝）与 `/settings → keymap`，捕获结果写回配置 `keybinds`；`src/tui/interactive.ts` 统一 keymap 分发、leader 提示动态替换前缀名。验证：`src/tui/keymap.test.ts`、`scripts/probe-tui-keymap.ts`（默认/超时/捕获/冲突/解绑/leader 改键/持久化）。
- [x] **Web（DeepSeek chat-demo 对等）— 深度思考 / 智能搜索开关**：输入区新增「深度思考」「智能搜索」胶囊开关（文案/提示对齐 chat-demo `zh.ts`），深度思考映射 `reasoningEffort`（关写 `none`、再次开启恢复上次档位，无档位隐藏），智能搜索映射 `webSearch`（`src/config/index.ts` 持久化 + `POST /api/settings` 同步 + `status.webSearch`）；`src/agent/loop.ts` 在 `webSearch=false` 时同时从工具 schema 与执行侧剔除 `web_search`。
- [x] **Web（DeepSeek chat-demo 对等）— 消息级编辑 / 重新生成**：服务端 `POST /api/sessions/:id/messages` 支持 `editIndex` / `regenerate`（按可落盘消息索引截断内存与 JSONL 会话文件，再以编辑文本重跑或保留原用户消息重跑，非法索引 409）；前端历史每条回答均提供复制/重新生成、每条用户消息提供行内编辑（取消/发送，Enter 提交、Esc 取消），编辑提交后从该条重建分支。验证：`probe:web` F16–F18、`probe-web-ui.cjs`。
- [x] **Web（DeepSeek chat-demo 对等）— 侧栏时间分组 + 思考标题**：工作区内会话在置顶项之后按本地零点分桶「今天 / 昨天 / 7 天内 / 30 天内 / 按月」（复刻 `sessionGroups.ts`）；思考块标题改为「正在思考 → 已思考（用时 N 秒）」（英文 `Thinking / Thought for N seconds`），点击折叠/展开并高亮当前搜索匹配。
- [x] **文档/配置**：`config.schema.json`、`omni.example.jsonc` 增加 `keybinds` / `leader.timeout` / `webSearch`；`npm run web:sync` 同步 `src/web/assets.ts`；更新 `AGENTS.md`、`Doc/tui-architecture.md`、`Doc/evolution-log.md`、`Doc/TODO.md`。

### Batch 2 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 175/175（含 keymap 7 项、approval-feedback 4 项、mini-expand 查找/raw 6 项） |
| `npm run tui:snapshot` | ✓ 53 场景 |
| `bun run scripts/probe-tui-keymap.ts` | ✓（默认/leader 超时/Ctrl+P/捕获/冲突/解绑/leader 改键/持久化） |
| `bun run scripts/probe-tui-copy.ts` / `palette` / `model-menu` / `interactions` | ✓ |
| `node scripts/probe-web-ui.cjs` | ✓ 58 checks（新增 12 项 DeepSeek 对等断言） |
| `npm run probe:web` | ✓（F12–F18 开关/工具过滤/编辑/重新生成/非法索引） |
| `npm run probe:bot` | ✓ 21 项 |
| mini 审批 PTY 回归（原审批 + 拒绝并说明） | ✓（过滤运行 miniSuite 对应两条 PTY 用例） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：Web UI 断言运行于隔离 Electron DOM + mock API，未在真实浏览器/真实 DeepSeek 后端做人工目检；TUI keymap 探针注入 `TuiKey` 事件并写入临时配置文件；mini PTY 用例使用 mock OpenAI 服务。上游仓库仅作只读源码参考，未直接拷入 Rust/TSX 文件（保持本项目无框架/单文件打包约束）。

## 五、Batch 3（2026-12-26）：Statusline / 终端标题 / 模型 Picker / 剪贴板图片 / 搜索来源

> 继续对照上游源码：OpenCode `packages/tui/src/app.tsx`（terminal.title）、`component/dialog-model.tsx` + `model-preference.ts`（模型搜索/收藏/最近）、`routes/session/find-view.tsx`；Codex `codex-rs/tui/src/terminal_title.rs` + `bottom_pane/title_setup.rs` + `bottom_pane/status_line_setup.rs` + `bottom_pane/status_line.rs`（terminal title / status_line 项与别名）、`clipboard_paste.rs`；DeepSeek chat-demo `components/search/SearchPanel.tsx` + `SourceCard.tsx`（搜索来源摘要与右侧面板）。

- [x] **TUI（OpenCode 对等）— 终端标题配置化**：新增 `src/tui/terminal-title.ts`（`opencodeTerminalTitle`：无标题 `Omni`、有标题 `Omni | <title>` 且 >40 字符截成 37+…；`terminal.title=false` 不管理标题；退出/销毁写空 OSC 0），接入 `/rename`、`/session`、`/resume`、自动标题与退出清理（`src/tui/commands.ts` / `interactive.ts`）。
- [x] **TUI（OpenCode 对等）— 可配置 Statusline 与 `/settings statusline` 面板**：新增 `src/tui/statusline.ts`（item id：`directory/io/cache/context/cost/model/effort/mode/rate`，规范化/空段隐藏/窄屏丢尾段/短目录回退），配置 `tui.statusLine` 驱动 `metaRow` 自定义渲染（`metaCustom`），未配置时保持原固定布局；`/settings statusline` 面板支持空格开关、←→ 排序、Enter 保存并持久化到 `tui.statusLine`（Esc 丢弃草稿）。
- [x] **TUI（OpenCode 对等）— 模型 Picker 搜索 / 收藏 / 最近 / variant 徽标**：新增 `src/tui/model-picker.ts`（多词 provider/model/label 搜索、收藏优先、`[收藏]/[最近]` 置顶分组并从其余组去重、effort/variant 右侧徽标、最近最多 10 个）；`handleMenuKey` 支持模型面板输入过滤、Backspace 清查询、Ctrl+F 收藏（持久化 `favoriteModels`/`recentModels`），确认切换记录最近使用（`persistModelPrefsToConfig`）；无匹配时安全显示空态。探针 `scripts/probe-tui-picker-extras.ts`。
- [x] **mini（Codex 对等）— 可配置 Statusbar + 动态终端标题**：`miniComposerStatus` 改为按 `mini.statusLine` 生成（Codex 命名项：`model-with-reasoning/model/reasoning/context-window-size/context-remaining/context-used/used-tokens/total-input-tokens/total-output-tokens/current-dir/project-name/git-branch/status/permissions/version/estimated-thread-cost/session-id/task-progress/plan-mode`，缺省等价原布局，空数组隐藏）；新增 `src/cli/mini-terminal.ts` 复刻 Codex `terminal_title`（默认 `activity/thread-name/project-name`、activity 两侧单空格、其余 ` | `、等待审批/回答 `[ ! ] Action Required`、别名归一化）；`MiniOutput` 按 running/action/idle 刷新 OSC 标题（含 100ms activity 帧）并在退出清空；`tui`/`mini`/`terminal` 配置与 schema/example 同步。
- [x] **mini（Codex 对等）— 剪贴板图片粘贴（Ctrl+V）**：新增 `src/cli/clipboard-image.ts`（macOS `osascript` PNGf/TIFF+sips、Linux `wl-paste`/`xclip`、Windows PowerShell，PNG 魔数校验、8MB 上限、临时目录落盘与失败清理），`installClipboardImagePaste` 在 mini TTY 拦截 Ctrl+V，将路径追加到 `runOpts.initialImages`（最多 4 张）随下一轮发送；无图/超限/失败给出提示。
- [x] **Web（DeepSeek chat-demo 对等）— 搜索来源摘要与右侧来源面板**：新增 `src/output/web-sources.ts` 从 `web_search` 编号块与 `web_fetch` `### url` 结果解析结构化来源（最多 8 条，http(s) 校验），`loop.ts` 通过 `ToolResultDetail.sources` 随 SSE 下发；Web 工具卡显示「已阅读 N 个网页」+ 站点 chips，点击打开右侧「搜索结果」面板（SourceCard：站点/标题/摘要/外链），Esc/遮罩/× 关闭；历史回放同口径重新解析。测试 `src/output/web-sources.test.ts` 与 `probe-web-ui.cjs`。
- [x] **配置/文档/同步**：`config.schema.json` 与 `omni.example.jsonc` 增加 `terminal.title`、`tui.statusLine`、`mini.statusLine`、`mini.terminalTitle`、`favoriteModels`、`recentModels`；`npm run web:sync` 同步 `src/web/assets.ts`；更新 `AGENTS.md`、`Doc/tui-architecture.md`、`Doc/evolution-log.md`、`Doc/TODO.md`。

### Batch 3 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 195/195（新增 statusline 3、model-picker 4、terminal-title 2、mini-terminal 5、clipboard-image 3、web-sources 3） |
| `npm run tui:snapshot` | ✓ 53 场景（模型/设置场景适配新分组与设置项） |
| `bun run scripts/probe-tui-picker-extras.ts` | ✓（状态行面板开关/排序/持久化/Esc 取消；模型搜索/Ctrl+F 收藏/最近/无匹配/持久化） |
| 既有 TUI 探针（keymap/copy/palette/model-menu/interactions） | ✓ |
| `node scripts/probe-web-ui.cjs` | ✓ 59 checks（新增搜索来源摘要/面板/历史回放/web_fetch） |
| `npm run probe:web` | ✓ |
| `npm run probe:bot` / `npm run test:desktop` | ✓ 21 项 / ✓ |
| mini PTY 回归（审批原用例 + 拒绝并说明 + 动态标题/状态行） | ✓（过滤 miniSuite 对应用例） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：TUI 探针用注入 `TuiKey` 事件 + 临时配置文件驱动真实渲染树；mini PTY 用 mock OpenAI 服务；剪贴板图片的平台命令通过注入 runner 单测覆盖（macOS 真实剪贴板命令未在本轮人工验证），Web 搜索面板在隔离 Electron DOM 中验证。上游源码仍未拷入库，按交互/数据语义复刻。

## 五之二、Batch 4（2026-12-26）：Web 继续生成 / 历史 ZIP、TUI 剪贴板图片

> 上游源码依据：DeepSeek chat-demo `components/messages/AssistantMessage.tsx` + `services/chat/store.ts`（`continueReply` / `canContinueReply`）、`services/chat/backup.ts` + `services/chat/history/*`（`export_format_version: 3` ZIP：STORE 写入、STORE/DEFLATE 读取、manifest/会话树/索引）、`components/settings/SettingsDialog.tsx`（导出/导入入口）；Codex `clipboard_paste.rs` + `transcript_image.rs`（剪贴板图片读取、4 张上限、转录区图片占位预览）。

- [x] **Web（DeepSeek 对等）— 继续生成（Continue）**：`src/agent/loop.ts` 支持 `continuePrefix`（首步把已有回答前缀作为末尾 assistant 发给模型，新流只产出续写，组装最终 assistant 时拼回同一条回复）；`src/web/server.ts` `POST /api/sessions/:id/messages { continueIndex }`（仅允许最后一条有正文、无工具调用的助手回答；先移除旧回答并截断 JSONL，再广播 `continue.start { messageIndex, prefix }`；异常/取消且 loop 未落消息时恢复原回答，已流出部分则保留「前缀+续写」）；Web 仅在最后一条回答显示「继续生成」按钮，`continue.start` 替换旧回答块并预填前缀，`answer.chunk` 追加续写；历史回放同样仅在最后一条可续写回答显示。验证：`probe:web` F19–F20、`probe-web-ui.cjs`。
- [x] **Web（DeepSeek 对等）— 历史 ZIP 导出 / 导入**：新增 `src/web/archive.ts`（ZIP32 STORE 写 / STORE+DEFLATE 读、CRC32/大小/路径/加密/ZIP64 校验；严格交替 USER/ASSISTANT 消息树 `id/parent_id/role/fragments`、`manifest.json` 首位 v3、`chat_sessions/{id}.json`、`chat_session_index.json`；额外 `omni_*` 扩展字段供 Omni 回导保真，DeepSeek 读取时忽略未知字段；导入支持 DeepSeek 真实归档：按 `current_message_id` 回溯当前分支并转换 REQUEST/RESPONSE/THINK/FILE 片段）；服务端 `GET /api/history/export`（附件下载 `omni_data-YYYY-MM-DD.zip`）与 `POST /api/history/import`（原始 ZIP 字节，先完整解析校验再替换全部 `.jsonl`，运行中拒绝，广播 session.deleted/session.created）；Web 设置新增「数据」页（`/settings data|history`、Ctrl+K 设置项）与导出/导入按钮（确认覆盖后上传，失败保留历史）。测试 `src/web/archive.test.ts`（5 项）、`probe:web` I1–I4、`probe-web-ui.cjs`。
- [x] **TUI（Codex 对等）— 剪贴板图片粘贴与文本内联预览**：新增 `src/tui/images.ts`（复用 `readClipboardImage` 平台命令/PNG 魔数/8MB 上限，Ctrl+V 追加 `runOpts.initialImages` 最多 4 张；`collectTuiImages` 合并 @ 提及图片与初始/剪贴板路径、文件头校验、去重与上限；`tuiImageSummary` 生成 `[图片] #1 name.png 640×480` 摘要并解析 PNG IHDR 尺寸）；`tui/interactive.ts` 在无模态浮层时拦截 Ctrl+V，成功/超限/空剪贴板/坏图 toast 提示，支持本地与共享 Server 远端附件，提交时以 vision `image_url` 发送并在转录区显示图片占位摘要；运行中排队消息（`PendingMessage.images`）保留图片附件不丢。测试 `src/tui/images.test.ts`、`scripts/probe-tui-clipboard.ts`。

### Batch 4 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 202/202（新增 archive 5、tui images 2） |
| `npm run tui:snapshot` | ✓ 53 场景 |
| `bun run scripts/probe-tui-clipboard.ts` | ✓（Ctrl+V 附加/上限/错误 toast、vision 消息去重、`[图片]` 摘要、排队保留图片） |
| 既有 TUI 探针（picker-extras/keymap/copy/palette/model-menu/interactions） | ✓ |
| `node scripts/probe-web-ui.cjs` | ✓ 61 checks（新增继续生成、数据页导出/导入） |
| `npm run probe:web` | ✓（新增 F19–F20 继续生成、I1–I4 导出/导入/DeepSeek 归档还原） |
| `npm run probe:bot` / `npm run test:desktop` | ✓ 21 项 / ✓ |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：ZIP 读写与 DeepSeek 归档转换用单测 + probe 构造的归档验证（未导入真实 DeepSeek 账号导出的二进制 ZIP，但字段/结构按上游 `format.ts`/`schema.ts` 对齐）；继续生成用 mock 模型验证续写合并/取消恢复边界，未人工目检真实 DeepSeek 后端；TUI 剪贴板读取通过注入读取器验证（真实系统剪贴板未在本轮人工验证），PNG 尺寸解析基于 IHDR 头。

## 五之三、Batch 5（2026-12-26）：Web 消息版本分支

> 上游源码依据：DeepSeek chat-demo `services/chat/branches.ts`（`normalizeSession` / `getVisibleMessages` / `buildMessageVersions` / `appendBranch` / `selectVersion`）、`components/messages/BranchSwitcher.tsx` + `AssistantMessage.tsx` / `UserMessage.tsx`（用户消息与助手回答均显示 `‹ index / count ›`，仅当前路径可切换）。

- [x] **Web（DeepSeek 对等）— 消息版本分支树与切换**：新增 `src/web/branches.ts`（纯函数：线性会话 → 轮/Turn 树；编辑用户消息创建同级 Turn 并保留旧分支及后续子树；重新生成回答在同一 Turn 下新增回复版本、旧回答及子分支保留；`activePath` 重建选中路径、`annotateBranchMessages` 输出 `_branch {id,kind,index,count,siblings}`；`selectBranchVersion` / `finalizeReply` / `replaceSelectedReply` / 侧车解析）。服务端：会话分支树持久化在 `${sessionFile}.branches.json`（JSONL 与导入导出格式不变）；`POST /api/sessions/:id/messages { selectBranch: id }` 切换并原子重写会话 JSONL，广播 `branch.changed`；编辑/重新生成/继续生成自动挂载分支（新回复注册为版本、失败/取消恢复旧选中回答、继续生成替换当前版本内容并保留工具消息）；`/clear` `/compact` `/rewind --chat|--both`、会话删除、历史 ZIP 导入清理分支树。Web：历史渲染按 `_branch` 在用户/助手消息操作行渲染 `‹ 1 / N ›` 切换器（边界禁用、点击 POST `selectBranch` 并重渲染），其他客户端经 `branch.changed` 刷新。验证：`src/web/branches.test.ts`（4 项）、`probe:web` F21–F23（编辑/重新生成后版本元数据、切回旧用户版本恢复旧后续、切换回答版本、非法版本 409、事件广播）、`probe-web-ui.cjs`（切换器渲染与点击 POST）。

### Batch 5 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 206/206（新增 Web branches 4 项） |
| `npm run web:sync` | ✓ |
| `node scripts/probe-web-ui.cjs` | ✓ 62 checks（新增版本切换器） |
| `npm run probe:web` | ✓（新增 F21–F23 消息版本分支） |
| `git diff --check` | ✓ |

**验证边界**：分支树以会话侧车文件保存，JSONL 仅保存当前选中线性路径（其它 Omni 端/旧版本 Omni 读取仍正常但不展示分支）；ZIP 导出/导入仅包含当前选中分支（未导出非选中分支树）；Web 用 mock/隔离 DOM 验证，未人工目检真实 DeepSeek 后端。未提交/推送。

## 五之四、Batch 6（2026-12-26）：TUI 转录查找/选区/语义复制/raw + 服务端持久队列/Stash/Take Back

> 上游源码依据：OpenCode `packages/tui/src/routes/session/find.ts` + `find-view.tsx`（FindBar 增量查找、仅搜索用户/助手正文、匹配计数）、`config/keybind.ts`（`session.find: <leader>f,super+f`）、`prompt/stash.tsx` + `component/dialog-stash.tsx`（`prompt-stash.jsonl`、最多 50 条、pop/delete）、`session/input_inbox`（持久队列、消费一次、重启唤醒）；Codex `markdown_copy.rs`（语义复制 Markdown/HTML）、`select_transcript`（键盘选区）、`toggle_raw_output`（Alt+R 原始输出）、`default_bindings`（F6/Ctrl+O/Alt+R 语义）。

- [x] **TUI（OpenCode / Codex 对等）— 会话内查找（Find）**：新增 `src/tui/transcript.ts`（`findSearchableLines` 仅 user/answer、`findTranscriptMatches` 大小写不敏感/正则转义/非重叠、`handleFindKey` 增量输入/Enter 下一个/Shift+Enter 上一个/↑↓/Backspace/Ctrl+U/Esc、`findBarText` 计数与「无匹配」）；keymap 新增 `session.find` 默认 `<leader>f,super+f`（OpenCode）；Find 打开期间消费按键不污染输入框草稿；状态栏显示 `Find: query · i / n · 按键提示`，匹配行渲染高亮（当前项 selBg、其余卡片黄底），`computeRows` 自动滚动到目标逻辑行。
- [x] **TUI（Codex 对等）— 键盘选区 + 语义复制**：keymap 新增 `transcript.select`（默认 F6）；`find.ts` 同模块实现 `enterSelectState` / `moveSelectFocus` / `selectionMarkdown` / `markdownToHtml` / `selectionHtml` / `copySelection`；↑↓/j/k 移动、PgUp/PgDn 翻页、Home/End、`y`/Enter 复制语义 Markdown、`h` 复制 HTML、Esc/q 取消；选区整行高亮 + 状态栏行号提示；HTML 输出转义并生成 h1-h6/strong/em/del/code/pre/ul/ol/blockquote/a/p 语义标签。
- [x] **TUI（Codex 对等）— 原始输出模式（Raw）**：keymap 新增 `transcript.raw`（默认 Alt+R）；`state.rawMode` 下 `buildBody` 对 answer 行不做 Markdown 渲染直接输出源文本（保留 `##`/`**` 等标记），状态栏 `[RAW]` 前缀；/new 重置等不破坏配置。
- [x] **服务端持久队列 + Take Back（OpenCode `session/input_inbox` 对等）**：新增 `src/web/inbox.ts`（JSONL 侧车 `<session>.jsonl.inbox.jsonl`，id/sessionId/text/mode/createdAt/source/attachments，损坏行忽略、原子重写）；服务端 `sessionInboxes` 内存缓存 + 持久落盘；REST：`GET/POST /api/sessions/:id/inbox`、`PATCH/DELETE /api/sessions/:id/inbox/:itemId`、`POST .../inbox/:itemId/take`（原子取回原文，二次取回 404）、`POST .../inbox/reorder`；`inbox.updated` SSE 同步多端；`run.end(completed)` 后自动出队（先移除落盘再广播再 `sendMessage`，只消费一次）；取消/失败保留队列；服务启动/`ensureSession` 加载侧车后唤醒（wake on restart）；`/send` 跨会话消息迁移到目标会话持久 inbox。
- [x] **Prompt Stash（OpenCode `prompt/stash.tsx` 对等）**：新增 `src/agent/prompt-stash.ts`（默认 `~/.config/omni/prompt-stash.jsonl` 尊重 XDG，兼容 OpenCode `{prompt:{text},timestamp}` 行格式并扩展 id/source，最多 50 条，进程内串行写，push/pop/remove）；REST `GET/POST /api/stash`、`POST /api/stash/pop`、`DELETE /api/stash/:id`；TUI keymap 新增 `prompt.stash` / `prompt.stash.pop` / `prompt.stash.list`（默认 `none`，OpenCode 同语义可经 `/keymap` 绑定）——暂存当前输入、取出最近暂存（草稿先暂存不覆盖）、列表命令面板；Web 输入区 Stash 按钮 + 弹窗（暂存当前输入/恢复/删除，恢复时当前草稿先入 Stash 不覆盖）。
- [x] **Web 队列 UI 接入持久 inbox + Take Back**：运行中 Enter 入队改为 `POST /api/sessions/:id/inbox`；SSE `inbox.updated` 实时同步队列；队列行双击编辑 PATCH、删除 DELETE、拖拽 reorder、steer↔queue 互转；新增取回按钮（空输入框回填；已有草稿则 POST `/api/stash` 保存而非覆盖）；run.end 不再由客户端本地消费 queue（服务端统一出队），仅保留 steerText 本地兜底；文档/同步 `web:sync`。

### Batch 6 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 212/212（新增 transcript 4、inbox/prompt-stash 2） |
| `npm run tui:snapshot` | ✓ 53 场景 |
| `bun run scripts/probe-tui-transcript.ts` | ✓（`<leader>f`/super+f Find 增量/计数/导航/草稿隔离、F6 选区 y/h 语义复制、Alt+R raw、配置 F7/F8/F9 Stash 保存/取出/列表） |
| 既有 TUI 探针（keymap/clipboard/picker-extras/copy/palette/model-menu/interactions） | ✓ |
| `npm run probe:web` | ✓（新增 J1–J5：持久 inbox 落盘/广播、PATCH、Take Back 原子性+404、reorder/DELETE、取消保留+completed 自动出队、Stash REST） |
| `node scripts/probe-web-ui.cjs` | ✓ 63 checks（新增队列 Take Back 回填/草稿入 Stash/Stash 面板恢复） |
| `npm run probe:bot` / `npm run test:desktop` | ✓ 21 项 / ✓ |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：Find/选区/raw 通过纯函数单测 + 真实 `runTuiInteractive` 渲染探针（注入按键 + OpenTUI 内存渲染器）；服务端队列/Stash 通过真实 `omni web` 进程 + mock 慢流验证持久化/自动出队与重启侧车（重启唤醒逻辑按代码与侧车落盘验证，未做独立进程重启探针）；未人工目检真实浏览器/DeepSeek 后端。未提交/推送。

## 五之五、Batch 7（2026-12-27）：跨端主题系统与即时预览

> 上游源码依据：OpenCode `packages/tui/src/context/theme.tsx`（主题目录/模式/自定义主题刷新）、`packages/tui/src/theme/discovery.ts`（`<config>/themes/*.json` 发现与同名覆盖）、`packages/tui/src/theme/resolve.ts` + `system.ts`（色板解析）、`component/dialog-theme-list.tsx`（主题列表搜索、`onMove` 即时预览 `themes.set`、Enter 确认、Esc `onCleanup` 还原）、`packages/ui/src/theme/themes/*.json`（内置主题命名/配色）。

- [x] **共享主题目录 `src/theme/catalog.ts`**：内置 `opencode`（默认沿用 Omni 深浅色板）、`tokyonight`、`gruvbox`、`catppuccin`、`nord`、`dracula`（含暗/亮双色板）；自定义主题扫描 `~/.config/opencode/themes`、`~/.config/omni/themes`、项目 `.opencode/themes`、`.omni/themes`（后者覆盖前者与内置同名主题，损坏 JSON 忽略）；解析兼容原生紧凑色板（`dark/light` + 可选 `tui.dark/light` 原始 TUI 键）、OpenCode V1（`theme.primary/text/background/...`，值支持 `{dark,light}`）、OpenCode V2 desktop（`light/dark.palette`）；导出 `serializableThemeDefinition` 供 Web 下发。
- [x] **TUI 命名主题与面板即时预览**：`src/tui/theme.ts` 新增 `refreshThemeCatalog` / `getThemeCatalog` / `setThemeCatalogForTests`，`themeFor(state)` 在 system/light/dark 基础色板上叠加命名主题色板（`isLightTheme` 改为显式 `isLight` 标记，衍生亮色主题仍正确走浅底深色映射）；`state.themeName` 默认 `opencode`。`/settings theme` 面板改为 OpenCode `DialogThemeList` 语义：模式 3 项 + 命名主题分组（opencode 首位，其余按名排序，显示 custom/project 来源），输入即时搜索过滤（数字空查询保留直选），↑/↓ 高亮即实时预览（下一帧重绘色板），Enter 确认记录 `themeSave { name, mode }` 并由 interactive `drainMenuIntents` 调用 `persistThemeToConfig` 写入 `config.theme`（JSONC 不自动改写提示手动），Esc/关闭经 `closeMenu` 还原打开时主题与模式。配置 `theme` 支持字符串简写或 `{ name, mode }`（`src/config/index.ts` + `KNOWN_CONFIG_KEYS`），interactive 启动读取 `cfg.theme` 并扫描自定义主题目录。
- [x] **Web 同步主题目录与 UI**：服务端新增 `GET /api/themes`（共享 `getAllThemeDefinitions(process.cwd())`，返回 builtins + 自定义色板与 `active`），`/api/status` 增加 `themeName` / `themeMode`，`POST /api/settings { themeName }` 校验目录、更新运行时 `cfg.theme.name` 并持久化 `config.theme.name`；Web 设置「主题」页新增搜索框 + 命名主题列表（色板 swatch、来源徽标），与 TUI 共用目录/配置：输入搜索/方向键高亮或鼠标悬停立即预览（按当前明暗模式取 dark/light 色板写入 `--bg/--surface/--text/--blue/--line*` 等 CSS 变量并设 `data-theme-name`），Enter 或点击提交 `POST /api/settings` 并写 localStorage，Esc 还原已保存主题；`webTheme` 模式分段保留并与命名主题叠加，跟随系统时随 OS 深浅色变化重算主题色板；首帧本地缓存主题名避免闪烁，状态刷新以服务端 `themeName` 为准并自动加载 `/api/themes`。
- [x] **配置/文档**：`config.schema.json` 与 `omni.example.jsonc` 增加 `theme`（字符串或 `{ name, mode }`）；更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`、`Doc/tui-architecture.md`；`npm run web:sync` 同步内嵌前端资源。

### Batch 7 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 217/217（新增 theme catalog 2、tui theme picker/persist 3） |
| `npm run tui:snapshot` | ✓ 53 场景（场景 17/43 适配模式+命名主题分组面板与行映射） |
| `bun run scripts/probe-tui-theme.ts` | ✓（配置加载 tokyonight/dark、自定义 forest 目录发现与 compact+tui 覆盖、搜索过滤/高亮即预览、Esc 还原、Enter 持久化 `theme.name/mode`、数字键切亮色并应用亮色色板） |
| 既有 TUI 探针（keymap/transcript/clipboard/picker-extras/copy/palette/model-menu/interactions） | ✓ |
| `npm run probe:web` | ✓（新增 K1–K2：`/api/themes` 内置+全局自定义主题、`status.themeName`、`themeName` 校验 400 与持久化 `theme.name`） |
| `node scripts/probe-web-ui.cjs` | ✓ 64 checks（新增 Web 命名主题列表/搜索预览 CSS 变量/Esc 还原/Enter 提交/键盘 ↓ 预览） |
| `npm run probe:bot` / `npm run test:desktop` | ✓ 21 项 / ✓ |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：TUI 主题探针用临时 XDG 配置/主题目录与 OpenTUI 内存渲染器（未人工目检真实终端配色）；Web 探针用隔离 Electron DOM + stub `/api/themes`（未在真实浏览器/真实系统深浅色切换下人工目检）；自定义主题解析覆盖原生/V1/V2 三种结构单测，未逐一导入全部上游内置主题 JSON；未提交/推送。

## 五之六、Batch 8（2026-12-27）：TUI 模型 Picker 变体同选 / 持久 Pending 队列、Web 附件卡片与 ZIP 原件/分支导出

> 上游源码依据：OpenCode `packages/tui/src/component/dialog-model.tsx` + `dialog-variant.tsx`（选模型后校验当前 variant，无效且有可选变体则 `dialog.replace(DialogVariant)`；Provider 维度/收藏/最近）、`session/input_inbox`（持久队列跨端同步/一次消费）；DeepSeek chat-demo `components/messages/MessageFile.tsx`（图片 120×120 / 混排 64×64 缩略图、失败态、文件卡、点击原件）+ `services/chat/history/*`（`FILE` 片段、`chat_sessions/{sid}_files/{file_id}_{file_name}` 图片原件、完整消息树/分支导出）。

- [x] **TUI（OpenCode 对等）— 模型 Picker variant 同选 + Provider 过滤**：`TuiState.modelEndpoints` 保存端点元数据（interactive / remote-state 同步）；`buildModelVariantMenu(state, provider, model)` 在选中模型后检查当前 `activeVariant`/`reasoningEffort` 是否在端点 `variants` / `reasoningEffortOptions` 中，有效则直接关闭，否则打开二级 `model-variant` 面板（`默认` + 思考级别 + 命名 variants 含 description/effort 说明）；确认命名 variant 写入 `activeVariant` + `variantsSave` 持久化到 `providers.<组>.models.<名>.variant`，思考级别写 `variantsSave`，默认项清 `activeVariant` 回模型默认；模型搜索面板新增 `Tab`/`Shift+Tab` 循环 Provider 过滤（全部 → 各 provider，标题显示 `模型 · provider`）。
- [x] **TUI（OpenCode input_inbox 对等）— Pending 队列接入持久 inbox**：新增 `src/tui/pending-inbox.ts`（`enqueuePendingDurable` / `consumePendingHead` / `syncPendingMutation` / `restorePendingQueue` / `subscribePendingInbox` / `applyInboxToPending`）；共享 Server 模式经 `/api/sessions/:id/inbox`（`source='tui'`、支持 `images` 路径，`ServerSession.onEvent` 订阅 `inbox.updated` 过滤 Web 项并保留本地 id），本地模式持久化到 `<session>.jsonl.inbox.jsonl` 侧车（JSONL 含 mode/images）；`ServerClient.request` 增加 PATCH/DELETE 方法；服务端 `drainInbox` 自动出队跳过 `source='tui'`（由 TUI 客户端先 `DELETE` 再发送，避免双发），Web 队列/Prompt 处理保持不变；TUI 启动/恢复会话恢复 pending，入队/编辑/删除/排序/消费全部同步持久 inbox，退出取消订阅。inbox 模块迁至 `src/agent/input-inbox.ts` 共享。
- [x] **Web（DeepSeek chat-demo 对等）— 消息附件卡片**：`renderMessageAttachment` 重写用户消息附件：图片按钮缩略图 120×120（混排文件时 64×64）、加载失败/缺失显示品牌描边 + 占位图标（`data-status=error`），文本/路径文件显示扩展名徽标 + 文件名 + 大小（或「路径」）文件卡，点击图片/文件卡片经 `previewAttachment` 预览；历史 `parseUserContent` 保留文本附件 size；CSS 新增 `.attach-thumb/.attach-card` 样式。
- [x] **ZIP 图片原件 + 分支树导出/导入（DeepSeek chat-demo 归档对等）**：`exportHistoryArchive` 从用户消息 content 提取内嵌 `data:image/*` → `FILE` 片段（`FileEntry`：id/file_name/file_size/export_path/is_image/width/height）并把图片二进制写到 `chat_sessions/{sid}_files/{file_id}_{file_name}`（位于全部会话 JSON 与索引之后）；`omni_branches` 扩展字段导出分支树（服务端导出路由读取 `${session}.jsonl.branches.json`）；导入时若归档无 `omni_messages` 则把 `FILE` 片段 + 原件还原为 `image_url` data URL（mime 由文件头识别），`omni_branches` 写回侧车恢复版本切换；ZIP 导入清理旧 `.inbox.jsonl` / `.branches.json` 保持一致。
- [x] **文档/资源**：更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`、`Doc/tui-architecture.md`；`npm run web:sync` 同步前端资源。

### Batch 8 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 222/222（新增 model-picker-variant 2、pending-inbox 2、archive 图片/分支 1、input-inbox 迁移后仍通过） |
| `npm run tui:snapshot` | ✓ 53 场景 |
| `bun run scripts/probe-tui-variant-pending.ts` | ✓（/model Tab provider 过滤、选 p2-b 弹出 variant 面板、frame 含「选择变体/fast · quick · low/默认」、选 fast 持久化到 providers.p2.models.p2-b.variant、本地 pending 侧车恢复并渲染排队/打断区） |
| 既有 TUI 探针（theme/transcript/model-menu/picker-extras/keymap/clipboard/copy/palette/interactions） | ✓ |
| `npm run probe:web` | ✓（新增 I5 分支树 ZIP 回导；J/K 队列/Stash/主题继续通过） |
| `node scripts/probe-web-ui.cjs` | ✓ 65 checks（新增消息附件卡片/失败态/文件卡/点击预览/历史解析） |
| `npm run probe:bot` / `npm run test:desktop` | ✓ 21 项 / ✓ |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：TUI 变体/Pending 探针用临时配置/侧车 + OpenTUI 内存渲染器；共享 Server pending 同步用单测注入假 ServerSession（真实 `/inbox` 端点/自动出队由 `probe:web` J1–J5 覆盖，未做真实双 TUI 客户端并发消费人工验证）；Web 附件卡片在隔离 Electron DOM 验证；ZIP 图片原件/分支树由单测 + probe:web I5 验证（未导入真实 DeepSeek 含图归档人工验证）；未提交/推送。

## 五之七、Batch 9（2026-12-27）：Web 回复步骤时间线（ReplyArea/SearchPanel）、导出选项（MD/JSON）与消息级 fork

> 上游源码依据：DeepSeek chat-demo `components/messages/ReplyArea.tsx` + `services/chat/view.ts` + `components/search/searchPanelState.ts`（思考/搜索步骤时间线、可折叠标题、来源登记与右侧搜索结果面板）；OpenCode `packages/tui/src/ui/dialog-export-options.tsx`、`packages/cli-rs/crates/tui/src/dialogs/export.rs`、`dialog-export-result.ts`（Markdown/JSON 格式、project/temp 位置、Thinking/Tools/Sanitize 开关、复制/保存与结果弹窗）、`packages/tui/src/routes/session/dialog-fork.tsx`、`packages/cli-rs/crates/tui/src/dialogs/fork.rs`（完整会话 / 用户消息倒序列表，before 分叉并把该提问恢复到输入框）。

- [x] **Web（DeepSeek ReplyArea/view.ts 对等）— 回复步骤时间线**：
  - 新增 `web/timeline.js`（`globalThis.OmniTimeline`，纯计算，app.js 与 Node 单测共用）：`buildReplyView` 归并相邻 thinking 块、普通搜索按 kind 聚合（deep_search 仅合并相邻同 kind）、open/find/read_link 分组、已完成 read_link 隐藏、来源登记去重编号（标题/站点/摘要/publishedAt 补齐）与正文 `[citation:N]` 角标；`getTotalThinkingSeconds` 与 `areaTitle` 对齐 DeepSeek `view.ts`（已思考用时 N 秒 / 停止 / 正在搜索 / 正在浏览网页 / 正在阅读链接 / 正在思考，图片搜索 state 可区分）。
  - `web/app.js` + `web/style.css`：新增 `.reply-area`（`.reply-area-head` 可折叠标题 + `.reply-area-steps`），历史渲染把同一助手消息的思考与探索工具（web_search/web_fetch/read_file/search_code/list_directory）归入同一时间线，标题由思考耗时/状态推导（只有搜索无思考时隐藏标题）；实时 SSE 通过 `startLiveThinking` / `ensureLiveReplyArea` / `closeLiveReplyArea` 接入，web_search/web_fetch 在 `tool.start` 立即以 wip 态渲染（正在搜索「q」/正在打开网页 url → 已阅读 N 个网页 / 未找到相关结果），失败显示失败态与错误摘要、取消/错误/非 completed 结束标记停止；`thinkingBlock.finish({stopped})` 显示「已停止」，`assistantBlock`/run.end/error/cancel 收口时间线；来源面板卡片保留编号 `source-index` 与 `.source-site`。
- [x] **Web（OpenCode dialog-export-options / export.rs 对等）— 会话导出选项**：
  - 新增 `src/web/session-export.ts`：`userPromptTextOf`、`exportMarkdownOf`（Thinking/Tools 开关）、`exportJsonOf`（Thinking/Tools 开关 + Sanitize 去思考/工具/元数据，排除 system）、`buildSessionExport`；`src/web/server.ts` 导出路由支持 `format=markdown|json`、`thinking/tools/sanitize=1|0`，`location=project|temp` 写入 `session-<uuid>.<md|json>`（项目 cwd 或 `os.tmpdir()`）并返回 `{ok,path,format,location}`，非法 location 400；无 location 保持下载附件兼容。
  - Web 导出弹窗 `openExportDialog`：行式选项 Format（Markdown/JSON 切换后选项组随上游变为 Thinking/Tools 或 Sanitize）、Location（项目/临时）、↑↓ 选择 / ←→ 或空格切换 / Enter 保存 / C 或按钮复制 / Esc 关闭；`showExportResult` 展示「已保存到 path」+ 复制路径/关闭（对应 dialog-export-result）；会话动作菜单与 `/export` 改为打开该弹窗。
- [x] **Web（OpenCode DialogFork / dialog-fork.tsx 对等）— 消息级 fork**：
  - `openForkDialog` 改为动态模态框列表：首项「完整会话」（`{n: messages.length}`），其余为用户消息倒序（正文片段 + 附件数 + 时间）；选择用户消息发送 `{beforeIndex: i}`（服务端保留该提问之前历史并返回 `prompt {text, attachments}`），成功后刷新会话、`selectSession` 跳转新会话并 `restorePromptToComposer` 恢复正文与附件 chips；历史用户消息新增操作按钮「从此消息分叉」直接触发 `beforeIndex` 分叉；`/fork` 无参打开该面板，`/fork <N>` 保留原语义。
- [x] **文档/资源**：更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`；`npm run web:sync` 同步 `web/timeline.js` 等前端资源。

### Batch 9 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 229/229（新增 `src/web/timeline.test.ts` 3、`src/web/session-export.test.ts` 4） |
| `npm run probe:web` | ✓（新增 L1 导出 Markdown/JSON/thinking/tools/sanitize 开关、L2 location=temp 写文件与非法 location 400、L3 beforeIndex 消息级 fork 返回 prompt + 保留前置历史、L4 完整会话 fork） |
| `node scripts/probe-web-ui.cjs` | ✓ 68 checks（新增 ReplyArea 时间线折叠/标题/搜索 wip·failed·empty·stopped/思考停止/实时时间线；导出弹窗 Markdown/JSON 行切换、Sanitize、C 复制 query、键盘 temp+Enter 保存、结果弹窗复制路径/Esc；分叉弹窗倒序行/附件恢复/完整会话/消息按钮直接分叉） |
| `npm run probe:bot` / `npm run test:desktop` | ✓ 21 项 / ✓ |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：时间线纯逻辑用 Node 单测 + 隔离 Electron DOM/mock 验证；`open/find/read_link` 步骤类型已由 `OmniTimeline` 归并并参与标题推导，但当前 Omni 后端工具事件仅 `web_search`/`web_fetch`，DOM 渲染主要覆盖思考与搜索/抓取步骤（open/find/read_link 的页面级行渲染尚未接真实工具源）；导出与 fork 使用 mock `/api/sessions/:id/{export,fork}` 与真实 probe-web 进程验证（location=temp 实际落盘并清理，project 分支未在仓库根目录实测以免污染工作区）；未做真实 DeepSeek 后端/真实浏览器人工目检；未提交/推送。

## 五之八、Batch 10（2026-12-27）：多问题提问工作流与多决策审批（TUI/Web/mini/Console/远程 Server）

> 上游源码依据：OpenCode `packages/schema/src/question.ts`（`questions: [{ question, header, options: [{ label, description }], multiple }]`、`Answer = string[]`）、`packages/core/src/tool/plugin/question.ts`（批量 questions → 逐题 form → `answers` 矩阵、`toModelContent` 格式、自定义回答恒可用）、`packages/tui/src/routes/session/permission.tsx`（once / always / reject + RejectPrompt 说明输入）；Codex `codex-rs/tui/src/bottom_pane/request_user_input/mod.rs`（多问题 overlay、逐题推进、选项描述/freeform notes、进度）+ `history_cell/request_user_input.rs`（逐题答案展示）+ `approval_overlay.rs` / `ExecApproval` 决策（Approved / ApprovedForSession / Denied with note / Abort）。

- [x] **ask_user 工具多问题协议（OpenCode question / Codex request_user_input 对等）**：
  - `src/tools/ask.ts`：新增 `AskQuestion` / `AskOption` / `AskQuestionsFn`；`questions` 数组（1–6 题，每题 `question/header/options[{label,description}]/multiple/custom`，空选项 = 纯自由输入）与旧版 `question/options/multiple` 双形态；`normalizeAskQuestions` 归一化/校验/截断，`buildAskResult` 生成 `answers` 矩阵 + 扁平 `choice/choices/custom`，`formatAskAnswersResult` 输出 OpenCode 同款 `User has answered your questions: "Q"="A, B", ...`；旧版工具结果文案与三参 `askUser` 调用保持兼容。
  - `createAskUserTool(askUser, askQuestions)`：`questions` 路径优先 `askQuestions` 批量回调，旧 UI 自动回退逐题 `askUser` 汇总；`Output.askQuestions?` / `RunOptions.askQuestions?` / `main.ts` attachRuntime / `routing-output` 贯通；工具 description + JSON Schema 同步（含 `questions` 与旧字段）。
- [x] **TUI（OpenCode question form / Codex request_user_input + approval overlay 对等）**：
  - `TuiAsk` 扩展 `questions/index/answers/header/optionDescriptions/batch`（旧单题状态构造保持兼容）；`TuiOutput.askUser` / 新增 `askQuestions` 共用串行队列；面板渲染 `[1/2 · header] 问题（单选/多选）`、选项 `label — description`、非末题确认行「下一题」、末题「确认」，单题渲染/预算/快照保持不变；`onAskKeyPress` 新增 `←` 上一题 / `→` 下一题，草稿按题保存与恢复（选中 + 自定义），`submitAsk` 逐题推进并在末题提交 `answers` 矩阵。
  - 审批多决策：`ApprovalResponse` 新增 `{ allow: true, remember?: boolean }`（`approvalAllowed` / `approvalRememberSession` / `approvalSessionKey`，拒绝 feedback 原样保留）；`TuiOutput.requestApproval` 返回 `ApprovalResponse`，按工具+精确摘要维护会话记住集合（命中自动放行不弹卡），`/new` 清空；审批卡提示 `[y] 批准 [a] 本会话记住 [n] 拒绝 [d] 拒绝并说明…`，`d` 进入卡片内独立反馈输入缓冲（`Enter` 提交 `{allow:false,feedback}`、`Esc` 返回审批卡不取消运行）；鼠标提示行按 `[y]/[a]/[n]/[d]` 实际列命中；`approvalPanelRows` / i18n 同步中英文。
- [x] **Web（多问题卡片 + 多决策审批卡）**：
  - `src/web/state.ts`：`PendingAsk.questions`、`pendingRegistry.addAskQuestions`（旧 `addAsk` 也发 `questions` 兼容字段）、`sessionApprovalKeys`（`rememberSessionApproval` / `isSessionApprovalRemembered` / `clearSessionApprovals`，`addApproval` 命中本会话记住直接放行）；`pendingSnapshot` 带 `questions`；`src/web/output.ts` / `routing-output.ts` 实现 `askQuestions`；`src/web/server.ts` `/ask` 接受 `answers` 矩阵（兼容 `choices`）并广播 `answers` + 扁平 `choices`，`/approval` 接受 `remember` / `feedback` 并记录会话记住、广播；删除会话清理记住。
  - `web/app.js` + `style.css`：多问题提问卡显示进度 `问题 n/total · header`、选项 `label + description`、单选/多选、自定义输入、上一题/下一题/确认（上一题保留草稿），提交 `{answers, choices}`；`ask.resolved` 逐题回显；审批卡提供 `拒绝并说明… / 拒绝 / 本会话记住 / 允许执行`，说明输入区独立提交与取消，`approval.resolved` 元信息区分本会话记住 / 拒绝并说明。
  - `src/server/client.ts`：远端 `ask.request` 多题优先本地 `output.askQuestions`（缺省逐题回退 `askUser`），POST 带 `answers`；审批 `remember` 标志转发到 Server。
- [x] **mini / Console 适配**：`MiniOutput.askQuestions` / `ConsoleOutput.askQuestions` 逐题展示进度/header/描述并汇总 `answers`（任一道取消返回 null）；mini 既有 `允许本次 / 本会话记住 / 拒绝 / 拒绝并说明…` 审批菜单与共享审批语义对齐。
- [x] **文档/资源**：更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`；`npm run web:sync` 同步前端资源。

### Batch 10 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 240/240（新增 `src/tools/ask.test.ts` 6、`src/output/ask-batch.test.ts` 2，扩展 approval-feedback / web/state / server/client） |
| `npm run probe:web` | ✓（新增 M1 多问题 `ask.request.questions`；M2 `POST /ask` answers 矩阵 + `ask.resolved` + 工具结果逐题回传；M3 审批 `allow+remember` 同会话第二次自动放行；M4 拒绝并说明 feedback 回传模型） |
| `node scripts/probe-web-ui.cjs` | ✓ 70 checks（新增多问题卡片进度/描述/单选多选/上一题草稿/answers 提交/用户回答回显；审批多决策按钮/remember/feedback POST/resolved 元信息） |
| `bun run scripts/probe-tui-ask-approval.ts` | ✓（多问题面板进度/header/描述、←→ 草稿恢复、answers 矩阵；审批 a 本会话记住自动放行、d 反馈输入/Backspace/Enter、Esc 返回、英文提示） |
| `npm run tui:snapshot` + 既有 TUI 探针（interactions/variant-pending/theme/transcript/model-menu/picker-extras/keymap/clipboard/copy/palette） | ✓ 53 场景 + 全通过 |
| `npm run probe:bot` / `npm run test:desktop` | ✓ 21 项 / ✓ |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：多问题与审批多决策通过 mock/隔离 Electron DOM/OpenTUI 内存渲染/单测与真实 probe-web 进程验证；本会话记住按「同工具 + 精确摘要」匹配（与 mini 既有实现一致，不支持通配或命令前缀）；并发多个审批/提问仍按队列串行展示（未合并为单次批量决策表单）；未做真实浏览器/真实 DeepSeek 后端/真实终端人工目检；未提交/推送。

## 五之九、Batch 11（2026-12-27）：托管 Worktree（TUI/Web）与通知分类/未读（TUI/Web）

> 上游源码依据：Codex `codex-rs/tui/src/worktree_startup.rs`、`app/managed_worktree_creation.rs`、`managed_worktree_tools.rs`、`worktree_browser.rs`（本地托管 worktree 创建/失败保留提示/浏览/删除/切换）；OpenCode `packages/tui/src/component/dialog-workspaces.tsx`、`packages/cli-rs/crates/tui/src/dialogs/worktrees.rs`（worktree 列表/新建/删除确认/当前 checkout 回退）、`packages/tui/src/attention.ts`、`feature-plugins/system/notifications.ts`、`context/session-tabs.tsx`（attention 分类通知 + session tab `unread: activity|error`）。

- [x] **托管 Worktree（主会话级，非仅 delegate 临时隔离）**：
  - 新增 `src/agent/worktree.ts`：`findRepoRoot`/`findGitRoot`、`normalizeWorktreeName`、`createManagedWorktree`（`<主仓库>/.omni/worktrees/<name>`、默认分支 `omni/<name>`、HEAD 基线，失败回滚 worktree/目录/prune/分支）、`listManagedWorktrees`（porcelain 解析 + `.omni/worktrees.json` 元数据 + `dirty` + `current`）、`resolveManagedWorktree`、`removeManagedWorktree`（脏 worktree 默认抛 `ManagedWorktreeDirtyError`，仅 `force` 强删；仅清理 `omni/*` 分支，`keepBranch` 可保留）、`formatManagedWorktreeLine`。
  - TUI `/worktree` 命令：`list`/`new <name>`（创建并 `chdir` + `state.cwd`）/`use <name>`/`remove <name> [--force]`（删除当前 worktree 自动先回主仓库；脏改动提示 `--force`）；命令输出进命令面板 + toast，新增到命令补全/快捷键目录。
  - Web API：`GET/POST /api/worktrees`、`POST /api/worktrees/switch`、`POST /api/worktrees/remove`（运行中 409；脏 worktree 未 force 返回 409 `{dirty,requiresForce}`；删除当前 worktree 自动切回主仓库并广播 `workspace.changed`/`worktrees.updated`/`status`；`WebEventName` 新增 `worktrees.updated`）。
  - Web UI：工作区 `⋯` 菜单「托管 Worktree…」+ `/worktree`/`/worktrees` 命令打开动态模态框：列表（名称/分支/路径/当前/未提交改动徽标）、新建并切换（`POST /api/worktrees` → `switchWorkspace`）、切换、删除（脏状态二次确认后 force）；i18n/CSS 同步。
- [x] **通知分类 / 未读（TUI/Web）**：
  - 分类：`permission`（审批）、`question`（提问）、`done`（回合完成）、`error`（请求失败/后台子代理失败）、`subagent`（后台子代理完成）、`info`。
  - TUI：`TuiState.notifications` / `notificationSeq` + `pushNotification`/`pushNotificationEvent`/`markNotificationRead`/`markNotificationsReadByRef`/`markAllNotificationsRead`/`unreadNotificationCount`/`clearNotifications`/`formatNotificationLine`（上限 100，未读 `●`/已读 `○`，分类图标）；`TuiToast.category` 驱动右上角 toast 分类图标/着色；`TuiOutput` 接入审批/提问（未读 → 解决后已读）、请求失败、后台子代理、`notifyTurnDone`（回合完成历史）；`/notifications [unread|permission|question|done|error|subagent|read|clear]` 命令输出分类/未读过滤与已读/清空操作。
  - Web：`state.notifications`（localStorage 持久化最多 80 条），`pushWebNotification` 接入 `run.end(completed)`、`error`、`approval.request/resolved`、`ask.request/resolved`、`subagent.background`；非当前会话或页面隐藏记为未读，当前可见会话事件直接已读保留历史；侧栏铃铛未读徽标 + 会话行分类图标；通知中心模态框支持分类过滤条、点击通知跳转会话并标为已读、`全部已读`、`清除已读`、单条/按 ref 已读；`/notifications [category|read|clear]` 命令；i18n/CSS 同步。
- [x] **文档/资源**：更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`；`npm run web:sync` 同步前端资源。

### Batch 11 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 246/246（新增 `src/agent/worktree.test.ts` 2、`src/tui/notifications.test.ts` 4） |
| `npm run probe:web` | ✓（新增 N1 列表/新建/重名 400；N2 切换 worktree + status.cwd/current；N3 脏 worktree 409；N4 强删当前 worktree 自动回主仓库、删目录/`omni/*` 分支、列表清空） |
| `node scripts/probe-web-ui.cjs` | ✓ 72 checks（新增托管 worktree 面板列表/新建切换/脏确认强删/斜杠命令；通知中心 6 类事件/未读徽标与会话行/持久化/点击跳转已读/分类过滤/全部已读/清除已读） |
| `bun run scripts/probe-tui-worktree-notify.ts` | ✓（`/worktree` list/new/use/dirty guard/force remove 当前 worktree、`/notifications unread/read`、分类 toast 图标渲染） |
| `npm run tui:snapshot` + 既有 TUI 探针（ask-approval/interactions/variant-pending/theme/transcript 等） | ✓ 53 场景 + 通过 |
| `npm run probe:bot` / `npm run test:desktop` | ✓ 21 项 / ✓ |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：托管 worktree 使用真实临时 git 仓库/仓库内临时 worktree 验证创建/脏保护/强删/回滚与清理（探针结束删除 `.omni/worktrees` 与元数据，不污染仓库）；Web 本地工作区切换仍是全局 `chdir`（未做到每个 Web 会话独立 cwd/worktree 绑定）；TUI/Web 通知为进程内状态 + Web localStorage，不跨客户端/服务端同步，未接系统级桌面通知/声音（现有桌面设置通知保留）；mock/DOM/内存渲染验证，未做真实浏览器/真实终端人工确认；未提交/推送。

## 五之十、Batch 12（2026-12-27）：自定义命令/可执行插件、Automations、Web 时间线 Open/Find/ReadLink 行

> 上游源码依据：OpenCode `packages/core/src/config/plugin/command.ts`、`packages/core/src/command.ts`（`parseArguments` / 模板参数 / shell 插值）、`packages/schema/src/config/command.ts`、`packages/core/src/config/markdown.ts`（`command(s)` 目录 + frontmatter）；`packages/schema/src/automation.ts`（trigger/action/status/outcome/info）、`packages/cli-rs/crates/tui/src/dialogs/automations/*`、`packages/core/src/plugin/command/automation.txt`；`packages/plugin/src/promise/plugin.ts`（`define`/`setup`/commands/tools/hooks）；DeepSeek chat-demo `components/messages/ReplyArea.tsx`（SearchRow/OpenRow/FindRow/ReadLinkRow）与 `services/chat/view.ts`。

- [x] **可执行插件（OpenCode plugin define/setup 对等）**：
  - `src/agent/plugins.ts`：`PluginManifest` 新增 `commands?: string[]`、`executable?: string`；`readPlugin` 解析、`describePlugin` 展示、`pluginCommandDirs()` 暴露插件内 Markdown 命令目录；新增 `PluginCommandDef` / `PluginRuntime` / `loadPluginRuntime({ cwd, plugins? })`：对已启用（且受信）插件的 `executable` 动态 `import()`（带 mtime 查询缓存），支持默认导出函数 setup 或对象/命名导出 `{ commands, hooks, tools }`；标准化命令 `run`/`handler` 或 `template`、合并 hooks、包装 tools（过滤保留名 `ask_user`/`delegate`），单插件加载/setup/字段错误收集到 `errors` 不崩；新增 `pluginsByName()` 按显式清单解析插件，Web `/api/commands` 与 `/api/command` 用受信 `cfg.plugins` 避免全局启用缓存串用。
  - `src/main.ts`：`attachRuntime` 在 `setEnabledPlugins` 后加载 `pluginRuntime`，合并插件 hooks（在用户配置前）并把插件 tools 去重加入工具链（`ctx.runOpts.baseTools` 前）；加载警告受 `OMNI_DEBUG` 控制。
- [x] **自定义命令（OpenCode ConfigCommand / Codex reusable prompts 对等）**：
  - 新增 `src/agent/custom-commands.ts`：`CustomCommand` / `CustomCommandContext` / `CustomCommandResult`、`parseCommandFrontmatter`（description/agent/model/variant/subtask）、`normalizeCommandModel`、`parseCommandArguments`（引号分组 + `[Image N]` 保留）、`discoverCustomCommandsSync`（全局 `~/.config/omni|opencode/command(s)` < 项目 `.omni|.opencode/command(s)` 逐层覆盖 < 插件命令目录 < 可执行插件 commands < 配置 `commands`/旧 `command` 最后覆盖）、`loadCustomCommands`（异步合并插件命令与 errors）、`expandCommandTemplate`（`$ARGUMENTS`、`$1..$N`、最后一个占位吃掉剩余参数、无占位末尾追加 `\n\n<args>`、仅从模板原文识别 `` !`cmd` `` 并执行 shell、参数不能注入新的 shell 块、`$&`/`$$` 安全处理；`allowShell:false` 在未信任工作区拒绝 shell 插值）、`executeCustomCommand`（template 展开或 handler 返回 prompt/output/error）。
  - 配置：`src/config/index.ts` 新增 `CustomCommandConfig`、`commands`/旧 `command` 解析与 `KNOWN_CONFIG_KEYS`；`config.schema.json` / `omni.example.jsonc` 同步（含 `customCommand` definition 与 executable 插件说明）。
  - 入口贯通：TUI `TuiCommandResult` 扩展 `{ prompt }`，`runCommand` 未命中静态命令时执行自定义命令（output 进命令面板，prompt 交给 interactive 作为用户消息；运行中 prompt 入持久待发送队列）；Web `GET /api/commands` 返回目录、`POST /api/command` 返回 `prompt`，`web/app.js` 启动时合并 `/ 补全与快捷键目录`，`runSlashCommand` 将 prompt 走 `doSend`；mini/console 交互在本地未知斜杠命令分支执行自定义命令（prompt 替换用户消息发送、保留原命令回显），共享 Server 模式通过 `ServerSession.lastCommandPrompt` 把远端展开的 prompt 经 `remote.run` 发送。
- [x] **Automations（OpenCode Automation 对等）**：
  - 新增 `src/agent/automations.ts`：JSON 持久化 `$XDG_CONFIG_HOME/omni/automations.json`（原子写）；记录 `{id:'aut_…', name, directory, sessionId?, trigger(at|every|cron + tz), action(prompt|shell + to), expires, timeoutMs, status active|paused|done, nextDueAt, runCount, lastRunAt, lastOutcome, lastOutput, state, createdAt, updatedAt}`；`parseDurationMs`（ms/s/m/h/d 与英文单位）、`parseWhenMs`（`in N minutes`、本地墙钟 `YYYY-MM-DD[T ]HH:mm[:ss]`、RFC3339/Date.parse 兜底）、5 段 cron（列表/范围/步长、7=周日、本地时间、按日/小时跳转搜索）、`nextCronMs`/`computeNextDue`/`validateTrigger`；`list/get/create/update/pause/resume/delete`、`runAutomationNow`（手动运行保留周期排期，at 型完成）、`tickAutomations`（到期 active 执行；`expires` 过期标 done/expired；late/failed/skipped/expired outcome 记录；every 从 now 重新排期避免补跑一串）、`runShellAutomationAction`（shell -c、cwd=directory、超时、stdout/stderr 截断 4000）、`formatAutomationLine`。
  - 服务端：`src/web/server.ts` 新增 `GET/POST /api/automations` 与 `POST/DELETE /api/automations/:id/(pause|resume|run|delete)`（参数校验 400、不存在/操作失败 400）；`automationExecutor` prompt action 投递到 `action.to.session`/`record.sessionId`（运行中入持久 inbox queue，空闲直接 `sendMessage`，缺目标/不存在记 failed 输出），shell 走内置执行；2 秒定时 `unref` 调度 tick 并在退出清理；`WebEventName` 新增 `automations.updated`。
  - TUI：`/automations [list|add|pause|resume|run|delete|rm]`（别名 `/automation`）本地命令（加入 `isLocalTuiCommand`）：`add <name> [shell] every <5m|5 minutes>|at <when>|cron <5 段> <prompt|cmd>`、列表摘要、暂停/恢复/删除、手动 `run`（shell 捕获输出写入面板；prompt action 返回 `{prompt}` 交给当前会话）。共享 Server/Web 调度器负责后台定时执行；仅本地 TUI 进程无后台定时器。
  - Web UI：`/automations`/`/automation` 打开动态模态框（列表状态徽标/触发/动作/下次/上次/输出/运行次数、创建表单 every|at|cron + prompt|shell、暂停/恢复/立即执行/删除确认），i18n 中英文与 `.auto-*` CSS 同步；创建时带 `directory: status.cwd` 与当前 `sessionId`。
- [x] **Web 时间线页面级 DOM 行（DeepSeek ReplyArea 对等）**：
  - `web/app.js` 新增 `renderOpenBlock`（OpenRow：「浏览 1 个页面 / 浏览 N 个页面」+ 最多 5 个页面链接 chips + 「查看全部 N 个页面」打开来源面板；failed 显示错误）、`renderFindBlock`（FindRow：「正在查找关键词」wip / 「查找关键词」done chips `pattern (N)` ✓ / failed ✕ 与错误）、`renderReadLinkBlock`（ReadLinkRow：「正在阅读链接」wip shimmer + 页面链接，failed 提示）。
  - 实时 `toolBlock`：`web_fetch` 启动注册 timeline `open` + 渲染 ReadLinkRow，结果成功按 sources/url 转 OpenRow，失败 failed；`search_code` 注册 timeline `find` + 渲染 FindRow，结果解析「N 处」或行数生成 `query (N)` done/failed。历史 `renderHistoryTool` 对 `web_fetch`/`search_code` 同口径重建 OpenRow/FindRow；`web_search` 保持 SearchRow；CSS 新增 `.tl-pages/.tl-page/.tl-chips/.tl-chip`、shimmer 与失败态样式。
- [x] **文档/资源**：更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`、`Doc/tui-architecture.md`；`npm run web:sync` 同步前端资源。

### Batch 12 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 253/253（新增 `src/agent/automations.test.ts` 4、`src/agent/custom-commands.test.ts` 3：cron/时长/触发计算、CRUD/tick/run-now/expired/failed、frontmatter/参数/模板/shell/未信任拒绝、优先级/execute、可执行插件与坏插件隔离） |
| `npm run probe:web` | ✓（新增 O1 `GET /api/commands` + `/api/command` Markdown 发现/prompt 展开/shell 插值/未知命令；O2 `/api/automations` 创建校验/目录过滤/立即执行 shell 输出/pause/resume/delete/prompt 缺会话 failed） |
| `node scripts/probe-web-ui.cjs` | ✓ 75 checks（新增 DeepSeek Open/Find/ReadLink 页面级行实时+历史；自定义命令补全目录与 prompt 发送；`/automations` 模态创建/立即执行/暂停/删除确认；既有 fetch 摘要断言更新为表格标题口径） |
| `npx tsx scripts/probe-tui-custom-auto.ts` | ✓（TUI Markdown/配置命令 prompt、shell 插值、未知命令、`/automations` list/add/every/at/run(shell+prompt)/pause/resume/delete/校验） |
| `npm run tui:snapshot` + 既有 TUI 探针（ask-approval/interactions/clipboard/copy/keymap/model-menu/palette/picker-extras/theme/transcript/variant-pending/worktree-notify） | ✓ 53 场景 + 全部通过 |
| `npm run probe:bot` / `npm run test:desktop` | ✓ 21 项 / ✓ 27 项 |
| CLI smoke（管道输入 `/greet 世界` + mock server，本地 console 交互） | ✓ 未报未知命令，自定义命令 prompt 进入模型回合并完成 mock 回合（未做 mini 真 PTY 自定义命令回归） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：Automations 后台定时器只在 Web/共享 Server 进程运行（TUI/console 可 CRUD 与手动 run，本地单进程无后台调度）；prompt action 需要目标会话 id（Web 创建时带当前会话，缺会话/不存在记 failed）；cron 按进程本地时区计算且无秒级/时区换算，错过的多个周期不补跑；可执行插件仅信任目录加载、setup 每次加载可能重跑、失败隔离记录；自定义命令 shell 插值继承进程权限并在未信任工作区禁用；mini 自定义命令仅做本地管道 smoke，未做真 PTY；OpenRow/FindRow/ReadLinkRow 与自动化面板使用隔离 Electron DOM/OpenTUI 内存渲染/真实 Web 进程 + mock，未做真实浏览器、真实 DeepSeek 后端、真实终端配色人工目检；未创建/保留临时插件或 worktree 残留；未提交/推送。

## 五之十一、Batch 13（2026-12-27）：Automations 时区/补跑对齐、DeepSeek deep_search/image_search 时间线、mini 自定义命令真 PTY

> 上游源码依据：OpenCode `packages/schema/src/automation.ts`（trigger.tz / IANA 时区 / outcome）、`packages/core/src/automation/lifecycle.ts`（`LATE_AFTER = MINUTE`、`following`：`every` 保持 phase 并跳过错过槽位、`cron` 在 tz 下求 next、离开/重启后单次补跑）；DeepSeek chat-demo `components/messages/ReplyArea.tsx`（SearchRow 的 `isDeepSearchKind` / `isImageSearchKind` 分支与文案）、`services/chat/view.ts`（`deepSearchSearching` / `imageSearching` / deep_search 相邻合并）、`i18n/zh.ts`、`i18n/en.ts`；Codex reusable prompts / OpenCode ConfigCommand 的 mini 真 PTY 回归。

- [x] **Automations 时区与补跑语义对齐**：
  - `src/agent/automations.ts`：新增 `isValidTimeZone`、`zonedParts`、`zonedWallToMs`（Intl 墙钟↔UTC 换算，DST 跳过无效墙钟返回 null）；`parseWhenMs(value, now, tz)` 支持指定 IANA 时区的本地墙钟；`nextCronMs(expr, fromMs, tz?)` 支持指定时区（按目标时区墙钟搜索、最多 370 天，缺省保持本地算法）；`validateTrigger` 拒绝非法时区；`createAutomation` / `updateAutomation` 在计算 nextDue 前解析并持久化 tz。
  - `advanceRecord` / `tickAutomations`：`scheduled` 区分手动 run（不标记 late），仅计划触发超过 1 分钟记 `late`；`every` 按上一到期槽位相位推进 `phase + (floor((now-phase)/every)+1)*every`（停机错过多个周期只补跑一次并跳过其余槽位），`cron` 从 now 按 tz 重新计算；过期预检使用 `now > expires`；持久化文件重载后 nextDue/runCount/last* 保持，模拟跨进程重启单次 late + 相位续跑。
  - 单测扩展 `src/agent/automations.test.ts`（新增 IANA cron/墙钟解析、非法时区拒绝、停机 35 分钟单次 late 后 +40m/+50m 相位推进与重载持久化）。
- [x] **DeepSeek `deep_search` / 图片搜索事件接入 Web 时间线**：
  - `src/tools/web-search.ts`：`web_search` 新增可选 `deep?: boolean` 参数（深度搜索默认返回 8 条结果，description/schema 同步；前端将其映射为 `deep_search` 时间线）。
  - `web/app.js`：新增 `searchKindFor(name, args)`——支持 `web_search { deep: true }` → `deep_search`，以及显式工具名 `deep_search` / `image_search` / `deep_image_search` 或 `args.kind`；`renderSearchBlock` 按 kind 对齐 DeepSeek 文案（深搜完成「搜索到 1/N 个网页」、无结果「未搜索到合适内容」、失败「联网搜索暂不可用」、图片搜索 wip「图像搜索中...」）并写 `dataset.kind`；`toolBlock` 实时与 `renderHistoryTool` 回放均注册 timeline kind 并复用；`TIMELINE_TOOL_NAMES` / `formatToolArgs` 同步；i18n 中英文补齐 `search.deep*` / `timeline.deepSearching` 并修正 `timeline.imageSearching` 文案。
  - `web/timeline.js`：`areaTitle` 非图片搜索 wip 返回 `timeline.deepSearching`（对齐 DeepSeek `deepSearchSearching`），`src/web/timeline.test.ts` 扩展 `deep_image_search` 双 kind 与标题断言；`scripts/probe-web-ui.cjs` 新增实时/历史 deep_search 与 image_search 行断言（76 checks）。
- [x] **mini 自定义命令真 PTY 回归**：
  - 新增 `scripts/feature-tests/mini-custom-command-pty.py`：真实 PTY 启动 `omni mini`，验证配置 `commands.greet = GREET $ARGUMENTS` → 模型收到并回显 `ECHO:GREET 世界`、项目 `.omni/commands/shell.md` 的 `` !`printf PTY-SHELL-OK` `` 插值 → `ECHO:PTY-SHELL-OK`、可执行插件 handler → 直接输出 `PLUGIN-OUT:123`，并断言无「未知命令」且 `/quit` exit 0。
  - `scripts/mock-server.mjs` 新增 `/__mock/config { echoUser: true }`（不调用工具，将最后一条 user 内容以 `ECHO:<content>` 作为最终回答回显，用于验证 prompt 展开）；`scripts/feature-tests/mini.ts` 注册端到端用例（隔离 XDG/配置/信任工作区/插件/项目命令，断言 7 项）。
- [x] **文档/资源**：更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`；`npm run web:sync` 同步前端资源。

### Batch 13 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 254/254（`src/agent/automations.test.ts` 5：新增时区/相位/重启补跑用例；timeline 单测扩展 deep_image_search/areaTitle） |
| `npm run probe:web` | ✓ 全部通过（O1–O2 保持通过） |
| `node scripts/probe-web-ui.cjs` | ✓ 76 checks（新增 DeepSeek deep_search/image_search 实时+历史、空/失败/图片搜索文案、timeline kind） |
| `scripts/feature-tests/mini-custom-command-pty.py` + mini suite 新用例 | ✓ 直接运行 JSON 全 true；miniSuite 单用例 runner 7/7 断言通过（prompt/config/项目 Markdown shell 插值/插件 handler/无未知命令/exit 0） |
| `npx tsx scripts/probe-tui-custom-auto.ts` | ✓（automations 变更后 TUI 命令链路保持通过） |
| `npm run probe:bot` | ✓ 21 项 |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：Automations 后台 tick 仍只运行在 Web/共享 Server 进程（本轮补齐 tz/相位/单次补跑与重启持久化，未新增独立 `omni automations daemon`，本地 TUI/console 仍无后台调度）；未支持 event 触发与 code action；cron 仍为 5 段无秒级、不补跑错过槽位（与上游一致）；deep_search 为 Omni 工具适配（`web_search deep=true` / 显式工具名），未消费真实 DeepSeek 服务端 `server_tool_use` SSE 流；mini PTY 为 `OMNI_LOCAL=1` 本地路径，未覆盖共享 Server 远端 PTY；Web 会话级 cwd/worktree 绑定、通知跨端同步/系统通知仍待后续；mock/隔离 Electron DOM/真实 PTY（mini）验证，未做真实浏览器、真实 DeepSeek 后端、真实终端配色人工目检；未提交/推送。

## 五之十二、Batch 14（2026-12-27）：Web 会话级 cwd/worktree 独立绑定（RunOptions/ToolContext 贯通）

> 上游源码依据/既有基线：复用既有 `ToolContext.cwd`（worktree 子代理约定）补齐 Web 多会话全局 `process.chdir` 差距；Codex managed worktree（`managed_worktree_creation.rs`/`worktree_browser.rs`）与 OpenCode worktrees（`dialogs/worktrees.rs`）的会话级工作区切换语义；共享 Server 工作区 worker 的隔离边界保持（仅允许该工作区根及其子目录，含 `.omni/worktrees`）。

- [x] **RunOptions / ToolContext / 上下文 cwd 贯通**：
  - `src/agent/types.ts`：`RunOptions.cwd?: string`（会话级工作目录，缺省 `process.cwd()`）。
  - `src/config/index.ts`：`loadConfig(overrides, cwd?)` 项目配置发现按显式 cwd 查找。
  - `src/main.ts`：`prepareRun(overrides, { cwd? })` 按 cwd 加载配置、信任判定、注入 `runOpts.cwd`；`attachRuntime(..., { cwd? })` 统一使用 `runtimeCwd` 构建插件运行时 / HookRunner / autoReviewer 上下文 / diagnose 工具 / `discoverSubagents` / `runOpts.context.cwd` / `runOpts.cwd`；`wrapRunCommandWithSandbox` 改为从 `ToolContext.cwd` 取沙箱基准并透传原始 toolCtx。
  - `src/agent/loop.ts`：主循环固定 `runCwd = opts.cwd ?? process.cwd()`，用于系统提示词、ToolContext.cwd、diagnoseAfterEdit 检查、`saveThinking` 落盘；`src/agent/context.ts`：`ContextOptions.cwd`，全局/项目记忆、repo map、技能发现、相关文件预载、全局记忆主题匹配均使用会话 cwd；`src/agent/review.ts`：`captureCommand`/`collectDiff` 支持 cwd；`src/tools/delegate.ts`：worktree 基准与无 worktree 子代理 cwd 均跟随 `ToolContext.cwd`；`src/agent/thinking.ts`：`saveThinking(text, cwd)`。
- [x] **Web 会话模型与运行时按会话 cwd 绑定**：
  - `src/web/state.ts`：`WebSession.cwd`、`SessionConfig.cwd`；`src/web/server.ts`：`sanitizeSessionConfig` 校验 cwd 为存在的目录；`POST /api/sessions` 支持 `config.cwd` 或顶层 `cwd`/`directory`；新会话以该 cwd 写入 `meta.project`，恢复/按需载入会话从 `meta.project` 恢复 cwd；`listWebSessions` 的 `project` 按 live 会话 cwd 返回；`sessionMessages.meta.cwd` 回传当前 cwd；移除本地 Web 的全局工作区恢复拒绝（共享 Server `OMNI_INTERNAL_WORKER=1` 仍以 `assertSessionWorkspace` 限制在工作区根及其子目录内，保留 probe-bot 隔离）。
  - `runtimeFor(s)`：配置会话 `prepareRun(..., { cwd: sessionCwd })` + `attachRuntime(..., { cwd: sessionCwd, trust: isTrustedWorkspace(sessionCwd) })`；无配置会话新增 `workspaceBaseRuntime(cwd)` 按 cwd 缓存基础运行时（缓存隔离配置/信任/工具链），会话 clone 覆盖 `cwd`、`context.cwd` 与独立 Safety 闸门；工作区切换/`invalidateSessionRuntimes` 同步清缓存。
  - 会话相关路径改用会话 cwd：Web sendMessage 检查点、`runShell` ToolContext、`buildStatus`（`status.cwd`/git 信息取 `runOpts.cwd`）、斜杠命令 `/export` `/diff` `/session` `/fork` `/memory-apply` `/review` `/init` `/spec` `/rewind`/自定义命令、REST fork/export/finalize、`/api/commands?sessionId=`、`/api/files?sessionId=`；`bindSessionWorkspace` 持久化 `meta.project` 并通过 `stripContextScaffold` 清理旧 cwd 注入的项目记忆/预载/repo map/技能/MCP instructions 脚手架（`src/agent/context.ts` 新增 `CONTEXT_SCAFFOLD_PREFIXES`/`stripContextScaffold`）。
- [x] **会话级 workspace/worktree API 与 Web UI**：
  - `POST /api/sessions/:id/workspace { dir }`：运行中 409；校验目录，改绑 `session.cwd`、持久化 `meta.project`、清理旧上下文脚手架与运行时缓存，广播新事件 `session.workspace`（`WebEventName` 新增）。
  - `POST /api/worktrees/switch { name|path, sessionId? }`：带 `sessionId` 时只绑定目标会话到 worktree（不要求全局无运行、不改全局 `process.cwd`，返回 `sessionId/cwd/worktree`）；不带 `sessionId` 保持既有全局切换。
  - `web/app.js`：worktree 模态框新建/切换在存在活动会话时走 `/api/sessions/:id/workspace`（无会话回退全局切换）；SSE 订阅 `session.workspace` 更新 `state.sessions[].project`；不篡改全局 `state.status.cwd`，避免与服务器全局工作区状态不一致。
- [x] **探针/单测**：`scripts/probe-web.ts` 新增 P1–P4（真实临时 git 仓库 + 托管 worktree + 隔离目录，三个会话在全局切到 other 后并发运行 `read_file` + `AGENTS.md` 项目记忆，校验各自 cwd 与记忆不串；会话改绑 API 与 worktree `sessionId` 绑定、meta.project 持久化、后续回合执行目录、全局 status.cwd 不变）；`src/agent/context.test.ts` 新增 `stripContextScaffold` 用例；`scripts/mock-server.mjs` 新增 `cwdProbe` 模式回显工具结果与项目记忆标记；`scripts/probe-web-ui.cjs` worktree 模态框断言改为会话级 POST。
- [x] **文档/资源**：更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`；`npm run web:sync` 同步前端资源。

### Batch 14 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 255/255（新增 `stripContextScaffold` 单测） |
| `npm run probe:web` | ✓ 全部通过（新增 P1 会话创建/列表 cwd 绑定；P2 三会话并发独立 `ToolContext.cwd` + `AGENTS.md` 记忆；P3 会话改绑 API + meta 持久化 + 后续回合；P4 worktree `sessionId` 绑定不改全局 cwd） |
| `node scripts/probe-web-ui.cjs` | ✓ 76 checks（worktree 面板新建走会话级 `/api/sessions/s-wt/workspace`、通知中心等既有全通过） |
| `npm run probe:bot` | ✓ 21 项（共享 Server 工作区隔离保持：另一 worker 仍拒绝外来会话） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：会话级 cwd 已覆盖 Agent 执行/系统提示/上下文记忆/工具/检查点/slash 命令/分叉导出/worktree 绑定；Web 侧栏选择跨工作区会话时前端仍沿用全局 `switchWorkspace` 切换新会话默认工作区（已有会话保持各自 cwd 不受影响），未完全去掉该 UI 迁移路径；非全局 workspace 的基础运行时按 cwd 缓存，设置面板修改配置后依赖 `invalidateSessionRuntimes` 失效（未对所有设置项做细粒度失效）；共享 Server `OMNI_INTERNAL_WORKER=1` 限制会话 cwd 必须在工作区根及其子目录（支持 `.omni/worktrees`），外部目录绑定在该模式返回 400；删除 worktree 尚未检查是否有会话绑定；mock/隔离 Electron DOM/真实 Web 进程 + 临时 git 仓库验证，未做真实浏览器/真实 DeepSeek 后端/真实终端人工目检；未提交/推送。

## 五之十三、Batch 15（2026-12-27）：通知服务端存储、跨客户端同步与 Web 状态合并

> 上游源码依据/差距基线：OpenCode attention 通知 / session-tabs unread 语义（Batch 11 已做 TUI/Web 本地通知），本轮补齐服务端权威列表与跨客户端同步；沿用 Web SSE 事件协议与 localStorage 本地状态合并策略。

- [x] **服务端通知存储（`src/web/state.ts`）**：
  - 类型 `WebNotification` / `WebNotificationCategory`；内存权威列表 `webNotifications`（上限 80，`listWebNotifications()` 返回副本）；新增 `pushWebNotificationRecord`（按 `key` 幂等去重，`read:true` 可补记已读）、`markWebNotificationsRead({ id|key|refId|sessionId|all })`、`clearReadWebNotifications`、`resetWebNotificationsForTest`。
  - 事件钩子 `applyNotificationEvent` 接入 `emitEvent`（真实服务端事件自动生成权威通知，无需浏览器连接）：`run.end(completed)` → done（key `event:<seq>:done`，`notifKey=notif.doneText`）、`error` → error、`approval.request` → permission（`refId=approvalId`，key `ref:approval:<id>`）、`ask.request` → question（`refId=askId`，key `ref:ask:<id>`）、`subagent.background` → subagent/error；`approval.resolved`/`ask.resolved` 自动按 refId 标已读；状态变化后广播 SSE `notifications.updated`（含完整当前列表）。
- [x] **服务端 API（`src/web/server.ts`）**：
  - `GET /api/notifications` → `{ notifications }`。
  - `POST /api/notifications`：客户端推送通知（校验非空 text；支持 category/sessionId/sessionTitle/text/ts/read/refId/key/notifKey/notifParams；按 key 幂等返回 201 created / 200 dedupe，变化时 SSE 广播）。
  - `POST /api/notifications/read`：按 `id/key/refId/sessionId/all` 标已读，返回 `{ ok, changed, notifications }`，变化时广播。
  - `POST /api/notifications/clear-read`：移除已读并广播，返回 `{ ok, removed, notifications }`。
  - `src/web/events.ts`：`WebEventName` 新增 `notifications.updated`。
- [x] **Web 前端合并本地状态（`web/app.js`）**：
  - SSE 解析与长轮询回退均把事件序号挂到 payload `_seq`；订阅 `notifications.updated` 事件并调用 `mergeServerNotifications`。
  - `mergeServerNotifications`：服务端条目为权威（按 `key`/`refId`/已同步 id 匹配；本地化 `notifKey`/`notifParams`；服务端已读或本地乐观已读取并集），未同步的本地遗留 localStorage 条目保留，服务端已清除的已同步条目移除；排序截断 80 并重算本地序号；启动时 `loadNotifications()` + `syncNotificationsFromServer()` 合并。
  - `pushWebNotification` 双写（本地立即渲染 + 队列化 `POST /api/notifications` 写入服务端，按 key 幂等；事件处理器传入与服务器一致的 key：`ref:*` / `event:<seq>:*`）；`notificationSyncQueue` 串行化推送/已读/清除请求保证顺序。
  - 已读同步：`markNotificationRead` / `markNotificationsByRef` / `markSessionNotificationsRead` / `markAllNotificationsRead` 调用 `/api/notifications/read`；当前会话可见时 `autoReadVisibleNotifications` 自动标读并同步；`clearReadNotifications` 调用 `/api/notifications/clear-read`。
- [x] **测试/探针**：`src/web/state.test.ts` 新增服务端通知单测（自动事件/幂等/审批已读/clear-read/SSE 事件）；`scripts/probe-web.ts` 新增 Q1–Q3（真实服务端完成/审批自动通知 + 双 SSE 客户端 `notifications.updated` 广播 + 审批已读 + 客户端 push 去重/read by key/clear-read）；`scripts/probe-web-ui.cjs` mock 新增通知 API 与计数器，扩展通知中心断言（事件推送带 key/refId 写入服务端）并新增跨客户端同步用例（服务端列表 + 本地遗留合并、SSE 已读合并、本地推送去重、清除已读一致），共 77 checks。
- [x] **文档/资源**：更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`；`npm run web:sync` 同步前端资源。

### Batch 15 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 256/256（新增 `src/web/state.test.ts` 服务端通知用例） |
| `npm run probe:web` | ✓ 全部通过（新增 Q1 自动 done 通知 + 两个 SSE 订阅均收到 `notifications.updated`；Q2 审批 permission 通知 + resolved 自动已读；Q3 客户端 push 幂等去重 + read by key + clear-read 全部剩余未读） |
| `node scripts/probe-web-ui.cjs` | ✓ 77 checks（新增通知跨客户端同步：本地遗留保留、服务端列表/SSE 合并、已读同步、本地推送写服务端去重、清除已读本地/服务端一致；既有通知中心全通过） |
| `npm run probe:bot` | ✓ 21 项 |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：服务端通知当前为**进程内存存储**（上限 80，单 Web/共享 Server worker 内跨客户端同步；服务重启清空服务端列表，浏览器 localStorage 保留本地历史并会在下次同步时合并），未跨共享 Server 不同工作区 worker 同步，未接系统级桌面通知/声音；客户端事件推送与服务端自动通知通过一致 key 幂等合并，服务端文本为兜底、前端按 `notifKey` 本地化；SSE 长轮询回退与 SSE 均带 `_seq` 去重；mock/隔离 Electron DOM/真实 Web 进程验证，未做真实浏览器/真实 DeepSeek 后端人工目检；未提交/推送。

## 五之十四、Batch 16（2026-12-27）：Automations 独立守护进程、本地 TUI 后台调度、event/code action

> 上游源码依据：OpenCode `packages/schema/src/automation.ts`（`Event` trigger `{ server, event, args? }`、`CodeAction` `{ code, args? }`、`CodeResult { state?, done?, send? }`、`runSessionID`/`isRunSession` 语义）、`packages/core/src/automation/lifecycle.ts`（Watch/Event 生命周期、state 仅成功提交、done 结束、失败不提交 state）。

- [x] **事件与代码动作模型（`src/agent/automations.ts`）**：
  - trigger 新增 `{ type:'event', server, event, args? }`；`normalizeTrigger`/`validateTrigger` 校验非空 server/event 与对象 args；`computeNextDue` 对 event 返回 undefined；`formatAutomationLine` 显示 `event server/event`。
  - action 新增 `{ type:'code', code, args? }`（代码 ≤32KB）；`runCodeAutomationAction` 使用 `node:vm` 沙箱（`codeGeneration:{strings:false,wasm:false}`，无 `require`/`process`/`fetch`，仅注入 `input { state, now, runs, args, event? }` 与捕获日志的 `console`），超时使用 `timeoutMs`（默认 5s，上限 60s）；校验 `CodeResult` 仅允许 `{ state?, done?, send? }`、`send={ prompt, to?:{ subagent, model } }`（model 须 `provider/model[#variant]`）、state JSON ≤64KB 且可序列化；未知字段/非法返回失败。
  - `executeAction` 支持 code 内置/自定义 executor，code `send` 通过 prompt executor 投递（失败不提交 state/done）；`advanceRecord` 仅在非 failed/skipped/expired 时提交 `state`，`done:true` 置 `status:'done'` 并清 nextDue；event trigger 运行后 nextDue 保持 undefined。
  - 新增 `emitAutomationEvent({ server, event, args?, id?, timestamp? }, executor, opts?)`：匹配 active event 自动化，传入 `input.event = { id, timestamp, data }`，记录 `lastEventId` 幂等跳过重复事件 id，过期标 expired；新增 `enqueueAutomationPromptToSessionInbox(sessionId, prompt, mode?, source?)` 追加 `<session>.jsonl.inbox.jsonl`。
  - 跨进程锁：`automations.json.lock`（`openSync('wx')` + PID 存活/10 分钟 stale 清理），`tickAutomations` / `runAutomationNow` / `emitAutomationEvent` 获取锁避免 Web/TUI/daemon 重复触发；新增 `startAutomationScheduler(executor, { intervalMs, directory, onRun, runInitially, now })` 通用调度器（`tick()` + `stop()`，timer unref）。
- [x] **独立守护进程 CLI（`src/cli/automation.ts` + `src/main.ts`/`cli/help.ts`）**：
  - `omni automations list [--directory]` / `run <ref> [--web <url>]` / `pause|resume|delete <ref>` / `emit <server> <event> [json] [--id] [--web]` / `daemon [--interval <2s|2000>] [--web] [--directory] [--once]`；主入口 `CONSOLE_COMMANDS` 与帮助主题同步。
  - `createDaemonAutomationExecutor`：prompt action 有 `--web`/`OMNI_AUTOMATION_WEB_URL` 时 POST `/api/sessions/:id/messages`（Bearer 取 `OMNI_AUTOMATION_WEB_TOKEN`/`OMNI_WEB_TOKEN`/`OMNI_SERVER_TOKEN`）；否则写入目标会话 inbox 侧车（source=automation）；subagent target 返回 failed 说明；shell/code 内置执行。
- [x] **本地 TUI 后台调度（`src/tui/local-automations.ts` + `src/tui/interactive.ts`）**：
  - 新增 `createLocalAutomationExecutor` / `createLocalAutomationScheduler`：prompt 目标为当前会话且空闲时通过 `injectIdle` 注入输入循环（等价 Enter 提交，`waitForSubmit` 新增 `onInjectReady`）；运行中/审批/提问/菜单/草稿等 busy 状态通过 `enqueuePendingDurable` 持久入待发队列；目标为其它会话写 inbox 侧车；subagent target 返回 failed。
  - `interactive.ts` 本地模式（非 `runOpts.remote`）启动 2s 调度器，执行结果 pushLine meta 提示，退出 finally `stop()`；共享 Server 模式仍由服务端调度器统一执行（跨进程锁防双发）。
- [x] **API/UI/TUI 命令**：
  - `POST /api/automations/events { server, event, args?, id?, timestamp? }` 触发匹配自动化并广播 `automations.updated`（Web server）。
  - TUI `/automations add <name> [shell|code] event <server> <event> <prompt|cmd|code>`、`/automations emit <server> <event> [json]`；列表/用法提示同步 event/code。
  - Web `/automations` 模态框 trigger 增加 `event`（输入 `server event`），action 增加 `Code`；列表展示 `event server/event`、`code:` 首行。
- [x] **测试/探针**：
  - `src/agent/automations.test.ts` 新增 event/code/调度器用例（vm 日志/state/done/send 校验、非法字段/process 访问/超时失败、event 幂等与 done/state 提交、`startAutomationScheduler` tick/onRun）。
  - 新增 `scripts/probe-automations-daemon.ts`：独立 CLI daemon 同进程调度 shell + code action（code state/done/send → 会话 inbox 侧车、退出清 lock）、CLI `automations emit` event 触发与事件 id 幂等、`automations run --web` POST 到 Web API、本地 TUI executor/scheduler 空闲注入/繁忙入队/跨会话 inbox。
  - `scripts/probe-tui-custom-auto.ts` 扩展 TUI `/automations add ... code`、`event`、`emit`、列表 event 触发与状态提交。
  - `scripts/probe-web.ts` 新增 O3 event/code API 触发/幂等/state/done 检查；`scripts/probe-web-ui.cjs` 自动化面板既有 every/shell 用例保持通过（77 checks）。
- [x] **文档/资源**：更新 `AGENTS.md`、`Doc/upstream-alignment-2026-12.md`、`Doc/evolution-log.md`、`Doc/TODO.md`、`src/cli/help.ts`；`npm run web:sync` 同步前端资源。

### Batch 16 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 257/257（automations 单测 6：新增 event trigger/code action/vm 沙箱/调度器用例） |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（独立 daemon shell+code、event emit 幂等、--web prompt 投递、本地 TUI 注入/入队/跨会话 inbox） |
| `npx tsx scripts/probe-tui-custom-auto.ts` | ✓（TUI code/event 创建与 emit 触发、state 提交） |
| `npx tsx scripts/probe-tui-interactions.ts` + `npm run tui:snapshot` | ✓ / ✓ 53 场景（waitForSubmit 注入回调后交互链保持） |
| `npm run probe:web` | ✓ 全部通过（新增 O3 event+code API；P/Q 等既有全通过） |
| `node scripts/probe-web-ui.cjs` | ✓ 77 checks |
| `npm run probe:bot` | ✓ 21 项 |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：`code` action 使用 Node `vm` 沙箱（禁用字符串代码生成、无 require/process/fetch，但并非容器级安全边界），仅用于可信自动化；不支持上游完整 Code Mode 的静态工具授权/工具调用；`event` 需显式通过 `POST /api/automations/events`、`omni automations emit` 或 TUI `/automations emit` 桥接，尚未自动订阅 MCP server 事件流；daemon `code send` 的 `to.subagent` 及 prompt subagent target 暂不支持（返回 failed，提示使用 Web/共享 Server 调度器）；daemon 无 `--web` 时 prompt 仅落会话 inbox 侧车，需 Web/TUI 唤醒消费；跨进程锁保护 tick/run/emit，CRUD 写未全部加锁；本地 TUI 调度器仅本地模式、仅空闲且无草稿/模态时直接注入；mock/临时进程/隔离 DOM/内存渲染验证，未做真实浏览器/真实 DeepSeek 后端/真实终端人工目检；未提交/推送。

## 五之十五、Batch 17（2026-12-27）：DeepSeek server_tool_use 事件流桥接、Web 跨工作区会话与 worktree 删除保护、通知持久化·跨 worker·系统通知

> 上游源码依据：DeepSeek chat-demo `src/services/api/types.ts`（Anthropic 兼容扩展模式 `MessageStreamEvent`：`content_block_start` 原子下发 `server_tool_use` / `web_search_tool_result` / `web_fetch_tool_result`，`content_block_delta` 的 text/thinking/signature/citations/input_json，`message_delta` 标题与用量，`message_stop`）、`parseEvent.ts`（消费所需字段校验，未知块跳过）、`client.ts`（`/anthropic/v1/messages` SSE，仅接受 `text/event-stream`，错误帧/断流报错）、`services/chat/reply.ts`（历史仅回传 kind=read_link 且带有效 signature 的调用与结果，省略历史思考与搜索结果；tool_result 合并）、`services/chat/view.ts` + `components/messages/ReplyArea.tsx`（search 按 kind 合并、deep/image 文案、open/find/read_link 分组与 read_link 仅进行态展示、来源编号与引用）；共享 Server 多工作区 worker 架构（`src/server/broker.ts` 独立进程）与浏览器 Notification API。

- [x] **Anthropic Messages 协议适配（`src/agent/anthropic.ts`）**：
  - `resolveAnthropicMessagesUrl`（根地址 / `/anthropic` / `/anthropic/v1` / 完整 `/messages` / OpenAI `/v1` 根兼容）；`buildAnthropicRequest`：system 合并、user/assistant（text + tool_use + 仅 read_link 的 server_tool_use/web_fetch_tool_result 回传，缺 signature 丢弃调用与结果）/tool（连续 tool_result 并入 user）历史转换、客户端工具 schema → `{name,description,input_schema}`、`deepseek_web_search`/`deepseek_read_url` 服务端工具 + `safety_check.level=high`（扩展模式）、`thinking.enabled/disabled`、`max_tokens`、命名 variant body deep-merge 与 headers 叠加、复用 `{sessionId}` 请求头占位解析。
  - `startAnthropicStream`：非 2xx 解析 `{error:{message}}` 并携带 `status`；非 `text/event-stream` 响应按协议错误；网络错误标记 `code='network'`。
  - `consumeAnthropicStream`：SSE 分帧器处理跨 chunk 多字节字符/CRLF/多行 data/注释/`[DONE]`；状态机折叠 `message_start`（id/model/usage）、`content_block_start`（text/thinking/tool_use/server_tool_use/web_search_tool_result/web_fetch_tool_result）、`content_block_delta`（text_delta/thinking_delta/signature_delta/citations_delta/input_json_delta）、`content_block_stop`（tool_use 定稿；首块初始 input 兜底）、`message_delta`（stop_reason/title/累计 usage）、`message_stop`、`ping` 忽略；流内错误帧/无名 error data 帧抛错；缺少 `message_stop` 断流抛错；usage 汇总 cache_creation/cache_read。
  - 服务端工具块桥接：`mapServerToolUseToOmni` → search/deep_search/image_search/deep_image_search 映射为同名搜索工具（含 `args.kind`/`deep`/`queries`/`argsPreview`）、`open_page → web_open`、`find_in_page → web_find`、`read_link → web_read_link`；`mapServerToolResultToOmni` → 来源 `ToolSource[]`（web_search_result 标题/URL/摘要、web_fetch_result 标题/URL/首行摘要）、错误文案（unavailable / url_not_accessible / url_not_allowed）、preview 行与字符数。
- [x] **配置/主循环接线**：
  - `protocol?: 'completions' | 'responses' | 'anthropic'` 贯通 `src/client.ts`、`src/config/index.ts`（providers 模型解析允许 anthropic）、`config.schema.json`（两处 enum）、`omni.example.jsonc`。
  - `src/agent/loop.ts`：检测 `activeEndpoint.protocol === 'anthropic'` → 用保留 `serverTools` 的历史构造 anthropic 请求（仍剥离 reasoning/usage 等非标准字段；`stripNonStandardFields` 默认剥离 `serverTools`，新增 `preserve` 参数）；流消费回调驱动既有 `thinking`/`onAnswer`/`onStreamProgress` 计时计速，服务端块原子触发 `output.onToolStep`、结果触发 `output.onToolResult`（`detail.sources`），seq 使用独立 1_000_000+ 区间避免与客户端工具冲突；服务端块随 `assistant.serverTools` 持久化（Web 历史回放 + 下一轮 read_link 签名回传）；usage 映射为 OpenAI 兼容计数（prompt/completion/total/cached）；anthropic 不进入 Chat→Responses 自动切换与 fallback 链。
  - `src/agent/messages.ts`：`NON_STANDARD_FIELDS` 增加 `serverTools`，`stripNonStandardFields(messages, preserve=[])`。
- [x] **Web 时间线实时/历史回放**：
  - `web/timeline.js`：新增 `serverResultSources` / `formatServerResultOutput` / `serverToolsToHistory`（与 loop 实时映射同口径：search/deep/image → 搜索名，open_page → web_open，find_in_page → web_find，read_link → web_read_link，结果来源/错误/OK）。
  - `web/app.js`：`toolBlock` 与 `renderHistoryTool` 新增 `web_open`（OpenRow 浏览 N 个页面/失败）、`web_find`（FindRow 关键词 chips wip/done/failed）、`web_read_link`（ReadLinkRow 仅进行态，完成或失败后隐藏并移除 timeline 条目）；`paintHistoryFromCache` 回放 `assistant.serverTools`（经 `serverToolsToHistory` 复用历史行渲染，已完成 read_link 不显示）；`TIMELINE_TOOL_NAMES`/`formatToolArgs` 同步；`src/output/format.ts` 补充工具摘要（open/find/read_link/deep/image）。
- [x] **Web 跨工作区会话选择去全局 `switchWorkspace`**：
  - `web/app.js`：侧栏会话点击、`pickSession`（Cmd+K）、`openNotificationSession` 直接 `selectSession`（会话级 cwd 已由后端独立绑定，不切全局工作区）；`refreshStatus(globalOnly = false)` 仅在 workspace 切换时忽略 sessionId 参数；`newSession(cwdArg)`/`state.draftCwd`，工作区分组 `＋` 在 workspacePrefix 模式保持全局切换、本地模式 `newSession(project)`；`doSend` 新建会话 `POST /api/sessions { cwd }` 并按返回/草稿 cwd 写入 sidebar project；`session.workspace` SSE 更新 project 并在当前会话时刷新 status；`activateWorktree` 绑定后刷新 status。
- [x] **worktree 绑定会话删除保护**：
  - `src/web/server.ts` `POST /api/worktrees/remove`：检查运行中之外的 live `sessions` cwd 与 `listSessions()` 持久化 `project` 是否位于目标 worktree 路径（含子目录），存在绑定会话即 409 返回 `{ error, boundSessions, dirty }`，即使 `force: true` 也拒绝；`probe-web.ts` P5 在全局切回主仓库后验证三绑定会话 id 返回、S3 未绑定不含、目录保留。
- [x] **通知持久化、跨工作区 worker 同步与系统级通知**：
  - `src/web/state.ts`：落盘 `$XDG_CONFIG_HOME/omni/notifications.json`（`OMNI_NOTIFICATIONS_FILE` 覆盖、`OMNI_NOTIFICATIONS_DISABLE=1` 关闭）；读写校验/去重/截断 80/损坏降级；锁文件（`openSync('wx')` + PID failover/stale 10s + 5ms 等待 + 超时尽力而为）+ 每次事务读磁盘合并 + 临时文件原子 rename；`syncWebNotificationsFromDisk()`、`startWebNotificationsFileSync(1500ms unref)`（发现外部写入/已读/清除后广播 `notifications.updated { older..., reason:'sync' }`）；`WEB_NOTIFICATION_NAMESPACE`（pid+随机）用于事件通知 key `event:<ns>:<seq>:<kind>` 避免多 worker/重启事件序号碰撞；`reloadWebNotificationsFromDiskForTest`；`resetWebNotificationsForTest` 同步清空白落盘文件（隔离测试）。
  - `src/web/server.ts`：`startWebService` 启动文件轮询并挂 server close 停止；`GET /api/notifications` 先同步磁盘（有变化广播 sync）；`src/web/status.ts` 暴露 `notifNamespace`；`web/app.js` 事件本地通知 key 使用 `state.status.notifNamespace` 与服务端对齐。
  - Web 系统通知：设置「通用 → 系统通知」开关（`#set-system-notifications`，localStorage `omni-web-system-notify`）；首次开启 `Notification.requestPermission()`，不支持/拒绝回退并提示；页面后台（`document.hidden` 或失焦）且已授权时，通过 `showSystemNotification` 弹系统通知（标题=会话名/Omni、正文、`tag=key`、`silent:true`），`systemNotifiedKeys` 去重，点击聚焦窗口/打开会话/标读；`pushWebNotification` 本地立刻触发，`mergeServerNotifications` 对新到达的未读服务端/跨 worker 通知触发（首次 `syncNotificationsFromServer` 静默不弹旧未读，`notificationInitialSyncDone`）；i18n 中英文与样式复用现有设置行。
- [x] **测试/探针**：
  - 新增 `src/agent/anthropic.test.ts`（8：URL 解析；请求形状/工具/变体/安全模式；历史 tool_result 合并与仅签名 read_link 回传；服务端工具块桥接六类；结果来源/错误；完整 SSE 流跨 chunk 消费回调顺序/用量/标题；错误帧/断流/初始 input/噪声容错；非 2xx/非 SSE/成功）。
  - `src/web/state.test.ts` 新增落盘/重启恢复/已读持久/跨进程磁盘合并/seq 不冲突/损坏降级用例。
  - `scripts/mock-server.mjs` 新增 `POST /anthropic/v1/messages`（完整 DeepSeek 扩展模式 SSE：思考/搜索/深搜/图搜/打开/查找/阅读链接/引用/用量/标题）与 `GET /__mock/last-anthropic` 请求记录；`scripts/probe-web.ts` 预置 `deepseek-anthropic` provider（protocol=anthropic），新增 R1–R5（模型切换、六类工具事件/来源/用量、请求形状、serverTools 持久化、第二轮仅回传 read_link+signature 不回传搜索）、Q4（XDG 通知落盘、外部 worker 写文件 SSE sync、GET 合并、已读落盘）、P5（绑定 worktree 删除保护）。
  - `scripts/probe-bot.ts` 新增跨工作区通知 4 项（worker B 读 A 完成通知、A 新回合写入触发 B SSE sync、B 标读落盘、A GET 看到已读）。
  - `scripts/probe-web-ui.cjs` 新增 3 项（跨工作区会话选择直接加载/status 按 sessionId/新建显式 cwd；server_tool_use 桥接实时行+assistant.serverTools 历史回放；系统通知开关/权限/后台弹出/去重/点击标读/前台不弹/拒绝回退），共 80 checks。

### Batch 17 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 266/266（新增 anthropic 8 + state 落盘 1） |
| `npm run probe:web` | ✓ 全部通过（新增 P5/Q4/R1–R5；既有 A–Q 全通过） |
| `node scripts/probe-web-ui.cjs` | ✓ 80 checks |
| `npm run probe:bot` | ✓ 25 项（新增跨工作区通知 4 项） |
| `npm run tui:snapshot` / `probe-tui-interactions` / `probe-tui-custom-auto` / `probe-automations-daemon` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：DeepSeek `server_tool_use` 桥接已接入主循环 `protocol=anthropic` 端点与 Web 时间线，但只用 mock `/anthropic/v1/messages` SSE 验证，未连接真实 DeepSeek 后端与真实浏览器人工目检；子代理（delegate）与 `/btw` 等辅助循环未走 anthropic 协议，anthropic 端点暂无 fallback 链；`content_block_delta` 的 citations 已解析/收集但未内联渲染 `[citation:N]` 角标，`message_delta.title` 仅解析未写入会话标题；`assistant.serverTools` 作为非标准字段落盘 JSONL（Chat/Responses 请求前剥离，Anthropic 保留）；通知落盘锁超时后尽力而为、跨 worker 同步依赖 1.5s 文件轮询（非实时 RPC），系统通知仅浏览器 Notification API（仅页面后台弹出、未接 OS 声音/任务栏徽标/TUI·mini 终端通知，Electron 托盘通知保持原实现）；mock/隔离 Electron DOM/OpenTUI 内存渲染/临时进程验证，未做真实浏览器/真实 DeepSeek 后端/真实终端人工目检；未提交/推送。

## 五之十六、Batch 18（2026-12-27）：Anthropic citations/标题/子代理/fallback、Automations MCP 订阅·code 工具授权·CRUD 锁、终端通知·任务栏徽标、真实 Chrome 探针

> 上游源码依据：DeepSeek chat-demo `services/chat/view.ts`（`joinTextBlocks` 引用角标插在块尾空白之前、未知引用 URL 追加来源、同块去重）、`components/search/CitationLink.tsx` + `services/markdown/parse.ts`（`[citation:N]` → 可点击来源角标、找不到来源移除、code 不替换）、`services/chat/reply.ts`（回传文本块不含 citations、`message_delta.title`）；OpenCode `packages/tui/src/attention.ts` / `packages/cli-rs/crates/tui/src/features/attention/{notify,focus}.rs` 与 Codex `notifications/{mod,osc}.rs`（OSC9/OSC777/BEL、tmux DCS passthrough、auto 终端检测、unfocused/always、focus 跟踪）；OpenCode `packages/core/src/automation/{event,code}.ts`（MCP 事件触发、静态 `tools.<path>(...)` 扫描与创建时授权、禁止 fetch/Bun、只读工具能力）；Chrome Badging API。

- [x] **Anthropic citations 内联角标（`src/agent/anthropic.ts` + Web）**：
  - SSE 状态机：文本块缓冲尾部空白，`content_block_stop` 按来源表生成 `[citation:N]` 并插在空白之前（对齐 `joinTextBlocks`）；来源登记按流内 `web_search_tool_result` 结果顺序 + `kind=deep_search` 的 `web_fetch_result`，`citations_delta` 未知 URL 追加编号、同块引用去重；流异常未 stop 时兜底冲刷；`result.content` 与 `onText` 流一致。
  - `chatMessagesToAnthropic`：助手历史正文回传模型前剥离 `[citation:N]` 展示角标（对齐 `toAssistantParam`）。
  - Web：`replyTimelineArea.registerSources` 汇总工具结果/历史 `serverTools` 来源（按 URL 去重）；`decorateCitationMarkers` 将正文文本节点中 `[citation:(\d+)]` 替换为 `.citation-badge`（`role=link`、`tabindex=0`、`title=来源标题+URL`、点击/Enter/空格 `window.open(url,'_blank','noopener,noreferrer')`；找不到来源的标记移除；`code/pre` 内不替换）；实时与历史答案（`assistantBlock` 捕获 priorArea sources / `paintHistoryFromCache` 传 area sources）共用；CSS `.citation-badge` 深色/亮色变量适配；`probe-web-ui.cjs` 真实 DOM 断言（2 个 badge、重复来源去重、缺失 `[citation:9]` 移除、点击打开来源、代码内保留、历史 serverTools 来源标题）。
- [x] **`message_delta.title` 会话标题落盘**：
  - `RunOptions.onSuggestedTitle`；loop anthropic 流完成后透传 `result.title`。
  - `src/web/status.ts` 新增 `applySuggestedTitle(s, raw)`（`cleanTitle` 清洗，仅空标题会话生效，写 `meta.title`、广播 `title`），`maybeAutoTitle` 复用；Web `sendMessage` 为会话运行时注入 `ro.onSuggestedTitle = (title) => applySuggestedTitle(s, title)`，首轮后自动标题跳过额外 Chat 请求。`probe:web` R2/R4 断言 SSE `title`、`meta.title`、会话列表标题。
- [x] **Anthropic 子代理与跨协议 fallback**：
  - `SubagentOptions` 新增 `endpoint?: ModelEndpoint`；`subagent.ts` 支持 `protocol=anthropic`：`buildAnthropicRequest`（`serverTools:false` 保持子代理工具白名单边界）+ `consumeAnthropicStream`（thinking → `emitThink`，`content`/`toolCalls` 回填，abort/停止沿用）；`delegate.ts` 从 `runOpts.models` 解析 `routedEndpoint` 并透传 `protocol/endpoint` 给 `runSubagent` 与 `resumeSubagent`（含嵌套）。
  - 主循环 fallback：`useAnthropic`/`useResponses` 改为可变，备用端点按自身 `protocol` 构建请求（Chat 端点走 `buildStreamParams`，anthropic 端点走 `buildAnthropicRequest` + `startAnthropicStream`），支持 Chat 主模型失败回退 anthropic 与反向；成功后 `output.onFallback` 照旧。
  - `mock-server.mjs` 新增 `failModel`（503 + `retry-after-ms:1` 加速 SDK 重试）、`anthropicDelegate`（主 tool_use delegate → 子代理 anthropic 文本 → 主 tool_result 文本）与 `anthropicRequests` 历史；`probe:web` R6（Chat 503 → anthropic 回退 + meta 提示 + server 工具桥接）、R7（主→子→主三轮 + tool_result 回传 + 3 个新请求）。
- [x] **Automations：MCP 通知自动订阅 + code action 静态工具授权 + CRUD 跨进程锁**：
  - `automationEventFromMcpNotification(server, method, params)`（`server`=MCP 连接名、`event`=notifications/`method`、`args`=params、`id/timestamp` 取 params 顶层可选）与 `handleMcpAutomationNotification`；`createMcpHandlers({ onNotify })` 透传；`main.ts` attachRuntime 闭包动态调用 `runOpts.onMcpNotify`；Web `startWebService` 设置 `onMcpNotify` → `handleMcpAutomationNotification` → 广播 `automations.updated`，workspace/configured runtime 同步传递；TUI 本地调度器返回 `emitMcpNotification`，interactive 设置 `runOpts.onMcpNotify`；`mock-mcp.mjs` ping 后推送 `notifications/message`（params.data.eventId/text）；`probe:web` O4 断言 MCP ping → 自动触发 event code automation state/done 落库。
  - `scanCodeToolPaths(code)`：去除注释/字符串后扫描静态 `tools.<name>(...)`；仅允许 `read_file`/`list_directory`/`search_code`；拒绝动态访问（`tools['x']`、`const t = tools`）、未知工具、`fetch`/`Bun` 全局；`validateAction` 在 create/update 时执行扫描。
  - `runCodeAutomationAction`：vm 沙箱注入冻结的只读 `tools` 对象（仅扫描授权的工具；root=`record.directory`；`read_file` 256KB 截断、`list_directory` 200 项、`search_code` 递归深度 6/跳 node_modules·.git·.omni·dist/最多 50 匹配/非法正则错误文本；`resolveAutomationToolPath` 校验目录内且 realpath 防符号链接逃逸）；创建校验绕过时运行期再次拒绝未知工具。
  - `create/update/pause/resume/delete` 统一 `withSyncAutomationLock`（复用 `automations.json.lock`，`Atomics.wait` 5ms 自旋至 1s 超时报错），与 tick/run/emit 跨进程互斥。`automations.test.ts` 8（新增 code 工具授权/逃逸/动态拒绝/CRUD 锁/MCP 通知幂等）。
- [x] **终端通知（TUI attention）+ Web 任务栏未读徽标**：
  - 新增 `src/output/terminal-notify.ts`：`resolveTerminalNotificationMethod(auto)`（TERM_PROGRAM/TERM 含 iterm/wezterm/ghostty/kitty/warp → osc9，否则 bel；显式优先）；`formatTerminalNotification`（OSC9 `ESC]9;msg BEL`、OSC777 `ESC]777;notify;title;msg ST` + 分号→全角、BEL、控制字符清洗、UTF-8 字节截断（Ghostty OSC9 255B）、tmux DCS passthrough ESC 双写）；`createTerminalAttention`（`attention.notifications` 默认 false；`condition` 默认 unfocused，focused 跳过；always 强制；缺省 write=process.stdout）。
  - 配置 `attention`（`omni.example.jsonc`、`config.schema.json`、`config/index.ts` 解析 + KNOWN_CONFIG_KEYS）。
  - TUI：`TuiSession.onFocusChange` 订阅 OpenTUI renderer `focus`/`blur`；interactive 维护 `terminalFocused`、初始化 `terminalAttention` 并注入 `out.onAttention`（标题=会话标题/Omni）；`TuiOutput` 在 `notifyTurnDone`/`showNextApproval`/`showNextAsk`/`onRequestFailed` 触发；退出清理；单测 `terminal-notify.test.ts` 3 + `src/tui/attention.test.ts` 1。
  - Web：`renderNotificationBadge` 调 `navigator.setAppBadge(unread)` / `clearAppBadge()`（不支持/异常静默）；`probe-web-ui.cjs` 系统通知用例扩展 Badging 断言（setAppBadge(N)/clearAppBadge）。
- [x] **真实 Chrome headless 探针（`scripts/probe-web-browser.mjs`，`npm run probe:web:browser`）**：
  - 临时隔离 XDG 启动 mock-server + 真实 `omni web --local`，启动系统 Chrome（`CHROME_PATH` 可覆盖）headless + CDP：等待真实页面就绪（模型/状态渲染）、真实输入点击发送并等待 mock 流式回答与工具卡、DOM 注入 citation 角标验证计算样式/标题/URL/颜色/display、断言页面无 exception 且无 console.error；清理进程组与临时目录。
  - 结果：`chrome: Chrome/159.0.8154.113`，`ui-ready`/`chat-smoke`/`citation-smoke` 全部通过，`page-errors: []`、`console-errors: []`、`real-browser-check: PASS`。

### Batch 18 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 274/274（anthropic 10、automations 8、terminal-notify 3、TuiOutput attention 1 等新增） |
| `npm run probe:web` | ✓ 全部通过（新增 O4 MCP event 自动订阅、R6 跨协议 fallback、R7 anthropic delegate 三轮；R2/R4/R5 citations/title 断言） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks（新增 citations 实时/历史/点击/缺失来源/代码保护、Badging API） |
| `npm run probe:web:browser` | ✓ 真实 Chrome headless + mock 后端 PASS（无页面异常/console.error） |
| `npm run probe:bot` | ✓ 25 项 |
| `npm run tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-automations-daemon` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 27/27 |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek 后端未验证**——环境变量 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY` 均未设置；用户 `~/.config/omni/omni.json` 中存在付费/自定义 provider 密钥但未在未获明确授权的情况下发起真实计费调用；需要用户提供/授权真实 DeepSeek（或 Anthropic 兼容）端点后再做真实流验证。**真实终端人工目检**未完成（TUI 终端通知通过单测与内存渲染验证，未在真实终端窗口/多路复用器人工观察 OSC9/777 弹窗；没有 iTerm/Ghostty/WezTerm 等终端环境）。真实 Chrome 探针为 **headless + mock 后端**，验证真实浏览器引擎渲染/交互/样式与无异常，不等于真实 DeepSeek 流/人工视觉验收。Anthropic 引用编号为流式在线登记（与上游全量 prepass 在 search/open 交错场景可能有编号差异）；`[citation:N]` 写入持久化助手正文并在回传模型前剥离；子代理 anthropic 不声明服务端联网工具；MCP 自动订阅覆盖 Omni MCP stdio 通知与 HTTP GET 通知流（server=连接名、event=通知 method），不等同于上游完整 MCP `events()` 扩展/轮询游标，daemon 不连接 MCP；code action 静态扫描非完整 JS AST（模板内动态调用因未授权工具不可用），只读三工具限定 automation.directory，无 Code Mode 全工具目录/写操作/网络，vm 非容器级隔离；TUI 终端通知默认关闭且仅 TUI（mini/console 未接 focus 跟踪），Web Badging API 依赖浏览器支持，无 OS 声音/原生任务栏/系统通知音效；mock/隔离 Electron DOM/真实 Chrome headless/临时进程验证；未提交/推送。

## 五之十七、Batch 19（2026-12-27）：MCP Events 扩展/daemon 订阅、mini·console 终端通知与焦点、Electron 原生徽标与提示音

> 上游源码依据：OpenCode `packages/core/src/mcp/client.ts`（SEP-3415 `io.modelcontextprotocol/events` beta 扩展：`events/list` 分页 + 畸形条目过滤、`events/poll` 游标/truncated/hasMore/nextPollMs、`notifications/events/event`、3s 轮询下限）、`packages/core/src/automation/event.ts`（`AutomationEvent.input = { id: eventId, timestamp, data }`）；Codex `tui/src/tui.rs` focus 与 `notifications/osc.rs`、OpenCode attention focus/notify（DECSET 1004 + OSC9/OSC777）；Electron `app.setBadgeCount` / `BrowserWindow.setOverlayIcon` 与系统 Notification 声音语义。

- [x] **MCP Events（SEP-3415）扩展与轮询桥接**：
  - `src/tools/mcp.ts`：initialize capabilities 声明 `extensions: { 'io.modelcontextprotocol/events': {} }`；`supportsEvents()` 校验服务器 `capabilities.extensions`；`listEvents()` 分页 `events/list`（≤100 页，过滤缺 name/delivery/inputSchema/payloadSchema 条目）；`pollEvents()` 调 `events/poll { name, arguments?, cursor? }` 标准化 `{events,cursor,truncated,hasMore,nextPollMs}`；`McpServerHandle.events` 暴露 `{ list, poll }`。
  - `src/agent/automations.ts`：`automationEventFromMcpNotification` 特判 `notifications/events/event` → `{server,event:name,args:data,id:eventId,timestamp: Date.parse(ISO)}`；普通 `notifications/message` 保持 `event=method/args=params`。
  - 新增 `src/agent/mcp-events.ts` `createMcpEventPoller(getHandles, executor, {intervalMs,directory,file,onRun})`：3s 轮询下限、按 `(server,event,args)` 维护游标、按 handle 缓存事件类型、仅 `delivery` 含 `poll` 拉取、`emitAutomationEvent(id)` 幂等、`pollOnce/start/stop`。
  - 接入：Web `startWebService` 启动 poller（`onRun` 广播 `automations.updated`）并 server close 停止；TUI 本地 `createLocalAutomationScheduler` 通过 `deps.getMcpHandles` 启动 poller（interactive 传 `runOpts.mcpHandles`）；CLI daemon `connectDaemonMcp` 读取受信任目录配置 `mcpServers`，`onNotify` push 桥接 + handles 供 poller，`--once` 先 `pollOnce` 再 `tickAutomations`、前台 daemon 启动 poller 并退出 `closeMcpClients()`。
  - `scripts/mock-mcp.mjs`：声明 events 扩展，实现 `events/list`（`job.polled` poll）与 `events/poll`（首次 `mcp-poll-evt-1` cursor `mock-cursor-1`，后续空）；`scripts/probe-automations-daemon.ts` #5 验证 `omni automations daemon --once` 连接 mock-mcp 触发 event code action（state/done/lastOutput）。
- [x] **mini/console 终端通知与焦点跟踪**：
  - `src/output/terminal-notify.ts`：`FOCUS_REPORT_ENABLE/DISABLE`（DECSET 1004）、`focusKeyDirection`（`ESC[I`/`ESC[O`）、`installTerminalFocusReporter`（TTY 开启、keypress 吞焦点键防泄漏、onChange、卸载关闭 1004）、`emitAttention`（安全调用 Output.onAttention）。
  - `src/cli/interactive.ts`：注入 `terminalAttention` 到 `out.onAttention`；`attention.notifications && TTY` 时安装焦点上报并跟踪 `terminalFocused`；主回合结束（completed/aborted）派发 done；退出清理。
  - `ConsoleOutput` 在 `onRequestFailed`/`requestApproval`/`askUser`/`askQuestions` 触发 error/permission/question；`MiniOutput` 在 `onRequestFailed`/`requestApproval`/`askUser`/`askQuestions` 触发（TUI 仍由 `TuiSession.onFocusChange` + `TuiOutput`）。
  - 单测 `src/output/terminal-notify.test.ts` 5（焦点上报/吞键/卸载、emitAttention 异常隔离、ConsoleOutput attention）。
- [x] **Electron 原生任务栏徽标与通知提示音**：
  - `electron/bot-utils.cjs`：`normalizeSettings` 新增 `sound`（默认 false）。
  - `electron/main.cjs`：`rendererBadge` + `applyBadge()` 合并 `Math.max(rendererBadge, pendingCount)` → `app.setBadgeCount(total)` 与 Windows `mainWindow.setOverlayIcon(icon, 'N 条未读')`；`updateTray` 同步刷新；受信 IPC `omni:set-badge`（0..999 数字校验 + `assertSender`）与 `omni:pet-chat` `set-badge`；`desktopInfo`/`setBotSettings` 校验/持久化 `sound`；系统通知 `silent: !settings.sound`。
  - `electron/preload.cjs` / `pet-chat-preload.cjs` 暴露 `setBadge`；`web/index.html` 桌面设置新增 `#desktop-sound`；`web/app.js` 读写 `sound`，`renderNotificationBadge` 优先 `desktop.setBadge(unread)`（Electron 原生）再回退 Badging API。
  - `electron/main.test.cjs` 28 项（新增原生徽标/pending 合并/IPC 信任/非法值/提示音 `silent` 断言）。
- [x] **真实 Chrome headless 复跑**：`npm run probe:web:browser` 继续 PASS（Chrome/159.0.8154.113，真实页面发送/流式回答/工具卡/citation 样式/无页面异常，mock 后端）。

### Batch 19 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 277/277（automations 9、terminal-notify 5、TuiOutput attention 1 等） |
| `npm run probe:web` | ✓ 全部通过（含 O4 MCP notifications/message、R1–R7） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks |
| `npm run probe:web:browser` | ✓ 真实 Chrome headless + mock 后端 PASS |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（新增 daemon `--once` 连接 mock-mcp：events/list + events/poll 触发 event code action） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置中存在付费/自定义 provider 密钥，需用户明确授权或提供凭证后才能做真实计费端点验证；TUI/mini/console 的 OSC9/OSC777/焦点上报已由单测与内存/模拟验证，但未在真实 iTerm2/Ghostty/WezTerm 等终端人工观察弹窗与焦点行为。MCP events 实现 `events/list` + `events/poll` 轮询（未实现 `events/stream` 长连接推送/游标磁盘持久化/`x-mcp-header` 参数头/JSON Schema 深度参数校验）；`notifications/events/event` 推送依赖现有 MCP 通知流；daemon 仅受信任目录加载 `mcpServers`，`--once` 只轮询一次；TUI/mini/console 终端通知默认关闭（opt-in），Electron 提示音使用系统默认通知音（无自定义音频/音量/闪烁），原生徽标取托盘待处理与 renderer 上报的较大值；**Code Mode 全工具目录/写操作/进程级不可信隔离仍未实现**（当前只有 `read_file`/`list_directory`/`search_code` 只读静态授权 + 同进程 `node:vm`）；真实 Chrome 探针仍为 headless + mock 后端；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 端点授权并做真实流验证、真实终端人工复核；Code Mode 全工具目录与进程级隔离、MCP events/stream 推送与游标持久化、自定义通知音效。

## 五之十八、Batch 20（2026-12-27）：Code Mode 进程级隔离·写工具、MCP events/stream·游标持久化·x-mcp-header·Schema 校验

> 上游源码依据：OpenCode `packages/core/src/mcp/client.ts`（SEP-3415 `events/stream` 长连接与 `notifications/events/{active,event,heartbeat,error,terminated}`、`_meta['io.modelcontextprotocol/subscriptionId']` 路由、`events/poll` 游标、`x-mcp-header` → `Mcp-Param-*`（plain/base64 sentinel）、`inputSchema`/`payloadSchema` fail-closed 校验、POLL_INTERVAL_FLOOR_MS=3000）；`packages/core/src/automation/code.ts`（静态扫描授权工具能力、隔离运行时、`{state?,done?,send?}` 结果）。

- [x] **MCP Events `events/stream` 长连接推送 + 游标持久化**：
  - `src/tools/mcp.ts`：`McpTransport.request` 支持 extraHeaders；新增 `openSubscription`（stdio：订阅表按 `_meta.subscriptionId` 路由 `notifications/events/*`，`notifications/cancelled` 中止；HTTP：POST SSE 长连接逐帧解析，id 响应/超时/abort/错误结算 done）；`McpClient.openEventStream` 处理 active/heartbeat/event/error/terminated（按 payloadSchema 过滤事件，cursor 更新回调）；`McpServerHandle.events.stream`。
  - `parseMcpEventHeaders`（仅 properties 链、token 校验、primitive 类型、重复检测，非法跳过事件类型）、`buildMcpParamHeaders`（`Mcp-Param-<header>`，非 ASCII/特殊值 `=?base64?...?=`）、`validateMcpSchema`（object/array/string/number/integer/boolean/null + required/properties/additionalProperties/items/enum/allOf/anyOf/oneOf/minLength/pattern 等子集，非法 schema fail-closed）；`listEvents` 缓存 knownEvents，`pollEvents`/`openEventStream` 校验 arguments 并携带镜像头。
  - `src/agent/mcp-events.ts`：`syncPushStreams` 管理 push 长连接（desired 集合/自动 abort 过期流/流结束检查 active 后按游标重连）；游标落盘 `<automations.json>.mcp-events.json`（`cursorsFile` 可覆盖、原子 rename、容忍损坏）；`pollOnce` 在 `start()` 后 push 接管含 push 的类型，未启动（`--once`）回退 poll。
  - `scripts/mock-mcp.mjs` 增加 `events/stream`（`notifications/events/active` + event cursor `c1` + `resultType:complete`）与 `job.push`/`job.header` 事件类型；`scripts/probe-automations-daemon.ts` 新增前台 daemon push 长连接触发 event code action + cursor 文件断言；`automations.test.ts` 扩展 push 订阅/游标持久化/header/Schema 用例。
- [x] **Code Mode 进程级隔离与写工具**：
  - 新增 `src/agent/automation-code-sandbox.ts`：`AUTOMATION_CODE_CHILD_RUNNER` 纯 Node 子进程脚本（stdin JSON 输入、root realpath 目录边界、read_file/list_directory/search_code/write_file/edit_file、按静态扫描授权冻结 tools、仅注入 `__omniJson` 与 tools、上下文内 console、`codeGeneration:{strings:false,wasm:false}`、返回值 JSON 序列化）；`canIsolateAutomationCode()`（Node ≥22 且非 bun/electron）与 `runCodeInIsolatedChild`（`spawnSync --permission --allow-fs-read=<root> [--allow-fs-write=<root>] -e runner`，超时/启动失败回退或报错）。
  - `src/agent/automations.ts`：`AUTOMATION_CODE_TOOL_NAMES` 扩展为 `read_file/list_directory/search_code/write_file/edit_file`；`buildAutomationCodeTools` 增加 write_file/edit_file（1MB 上限、目录/realpath 防逃逸）；`runCodeAutomationAction` 优先子进程隔离；低版本/Electron/bun 回退加固 vm（JSON 输入 + 上下文 console + 无宿主对象）。
  - 单测新增：写/改工具生效与内容校验、路径逃逸拒绝且不写外部、未知工具创建拒绝、`input.constructor.constructor('return process')` 逃逸失败（process 不可达）。
- [x] **真实 Chrome headless 复跑**：`npm run probe:web:browser` 继续 PASS（Chrome/159.0.8154.113，mock 后端）。

### Batch 20 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 279/279（automations 11：新增 write/edit/逃逸/header/schema/push/cursor） |
| `npm run probe:web` | ✓ 全部通过（含 O4、R1–R7） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks |
| `npm run probe:web:browser` | ✓ 真实 Chrome headless + mock 后端 PASS |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（poll + push 长连接 + cursor 持久化） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` / `probe-tui-ask-approval` | ✓ 53 场景 / ✓ / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置中存在付费/自定义 provider 密钥（需用户明确授权或提供凭证后才能发起真实计费请求）；TUI/mini/console 终端通知/焦点与 Chrome 探针分别仅经单测/内存模拟与 headless mock 后端验证，未做真实终端/iTerm/Ghostty 弹窗与真实 DeepSeek 流人工目检。MCP events/stream 已实现 stdio 与 HTTP SSE 长连接，但未实现心跳看门狗超时判定、`maxAgeMs` 回放窗口截断、游标文件跨进程锁、`events/list` 缓存刷新/list_changed；JSON Schema 校验为常用子集（非完整 draft 校验器）；push 通用 `notifications/events/event` 仍走全局通知流。Code Mode 进程级隔离仅在 Node ≥22 生效（Electron/bun/低版本回退同进程加固 vm，非进程级安全边界）；权限模型只开放 automation 目录文件读写，工具目录仍限于 5 个文件工具（无 shell/网络/MCP 全工具目录），静态扫描为词法级非完整 JS AST；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；MCP events 心跳/重放窗口/游标锁、Code Mode 全工具目录（含 MCP/网络/权限授权）、自定义通知音效。

## 五之十九、Batch 21（2026-12-27）：MCP Events 心跳看门狗·maxAgeMs·游标跨进程锁·list_changed、Code Mode 正则扫描

> 上游源码依据：OpenCode `packages/core/src/mcp/client.ts`（`MISSED_HEARTBEATS=3`、`UNGRANTED_SILENCE=90s`、`ActiveNotification.heartbeatMs`、`REPLAY_LIMIT_MS=60*60*1000`、`notifications/events/list_changed` 刷新事件类型、流心跳超时后按 cursor 重连、`events/poll` initial+truncated 游标语义）；Code Mode 静态扫描对代码中字面量/注释的边界处理。

- [x] **心跳看门狗**：`McpClient.openEventStream` 维护 `heartbeatMs`（默认 30000，`notifications/events/active` 可更新）与 `lastHeard`（active/event/heartbeat/error/terminated 刷新）；50ms unref 定时器在 `Date.now()-lastHeard > heartbeatMs*3` 时置 `timedOut`、`onError('MCP 事件流心跳超时…')`、abort 订阅，`done` 返回 `error` 使 poller 按游标重连；正常结束/abort 清理定时器。`scripts/mock-mcp.mjs` 新增 `job.silent`（仅 active heartbeatMs=50 后静默），`automations.test.ts` 以真实 stdio mock-mcp 进程验证 `done==='error'` 与错误文案。
- [x] **maxAgeMs 重放窗口**：`pollEvents`/`openEventStream` 输入支持 `maxAgeMs`；带字符串 cursor 续拉时缺省附带 1h（与 `REPLAY_LIMIT_MS` 一致）；`createMcpEventPoller` 新增 `replayLimitMs`（缺省 3600000）并随保存游标传给 poll/stream；单测断言首次轮询无 `maxAgeMs`、重启续拉带 `3600000`。
- [x] **游标跨进程锁**：`src/agent/mcp-events.ts` `acquireCursorLock`（`<cursorFile>.lock`，`openSync('wx')` + PID/10s stale 清理 + 5ms `Atomics.wait` ≤500ms）与 `updateCursorFile`（锁内读盘→合并内存游标→原子写盘→回填内存）；`setCursor`/`stop()`/`start()` 清理统一走锁；单测断言 `.mcp-events.json.lock` 释放。
- [x] **events/list 刷新**：`McpClient.dispatchNotification`/`installNotifyBridge` 统一 stdio 与 HTTP GET 通知入口，收到 `notifications/events/list_changed` 递增 `eventListVersion`；`getEventListVersion()` + `McpServerEvents.listVersion()`；poller `typeCache` 存 `{promise,at,version}`，版本变化或 30s TTL 到期重新 `events/list`；`syncPushStreams` 每轮按最新类型重建 desired 集合；单测验证同版本命中缓存、版本变化后重新 list。
- [x] **Code Mode 正则感知扫描**：`automations.ts` `stripJsNonCode` 识别正则字面量（运算符/表达式起点启发式、字符类/转义/flags），避免代码中 `/tools\.read_file\(/` 触发工具误判；`tools['x']`、`tools.read_file.call`、动态绑定仍拒绝；单测补充。
- [x] **Chrome headless 复跑**：`npm run probe:web:browser` 继续 PASS（mock 后端）。

### Batch 21 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 280/280（automations 12：新增心跳看门狗真实 stdio、listVersion 缓存、maxAgeMs/锁释放、正则扫描） |
| `npm run probe:web` | ✓ 全部通过（含 O4、R1–R7） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks |
| `npm run probe:web:browser` | ✓ PASS（Chrome/159.0.8154.113，mock 后端） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（poll + push + cursor） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置中付费/自定义 provider 密钥需用户明确授权/提供凭证；真实终端 OSC9/OSC777/焦点弹窗与真实 DeepSeek 流仍需人工复核。MCP 心跳看门狗为客户端定时器近似（未按 active 后续 heartbeatMs 变化重设静默窗口/无显式续订请求）；`maxAgeMs` 已透传但 `truncated` 回放批次边界仍简化；游标锁超时（500ms）放弃本次落盘仅保留内存；事件类型缓存为 30s TTL + list_changed 版本失效，无主动后台刷新订阅；Code Mode 静态扫描仍为词法级（非完整 JS AST），工具目录仍限 5 个文件工具（无 MCP/网络/权限全工具目录），进程级隔离仅 Node ≥22（Electron/bun/低版本回退加固同进程 vm）；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权与真实终端人工复核；Code Mode 完整 AST/全工具目录、MCP 心跳续订与 truncated 回放精确对齐、自定义通知音效。

## 五之二十、Batch 22（2026-12-27）：MCP truncated/hasMore 分批续拉·心跳续订、Code Mode 词法扫描器·语法校验

> 上游源码依据：OpenCode `packages/core/src/mcp/client.ts` poll 循环（`hasMore && progress` 立即续拉下一批、每批 cursor 作为检查点、仅批次完成/无进展时按 `Math.max(POLL_INTERVAL_FLOOR_MS, nextPollMs)` 等待、truncated 批次与 cursor 边界）；Code Mode 静态扫描需正确跳过注释/字符串/正则/模板字面量并对工具调用授权。

- [x] **MCP poll `hasMore`/`truncated` 分批立即续拉**：
  - `src/agent/mcp-events.ts` pollOnce 对每条匹配自动化最多 20 批循环：带持久化字符串 cursor 的首请求附带 `maxAgeMs: replayLimitMs`（缺省 1h），`hasMore && progressed` 时立即用新 cursor 续拉（不等待 3s 间隔），每批先 `setCursor` 落盘；`truncated` 批次边界按 cursor 续接，事件按 `eventId` 幂等。
  - `scripts/mock-mcp.mjs` 新增 `job.replay`（第一轮 `truncated+hasMore` cursor `replay-c1`，第二轮 `replay-c2`）；`automations.test.ts` 断言 fake handle 调用游标序列 `[null, 'replay-c1']`、runCount=2、游标文件落盘 `replay-c2`。
- [x] **events/stream 心跳续订**：
  - `scripts/mock-mcp.mjs` 新增 `job.heartbeat`（`active heartbeatMs=50` + 每 25ms 一条 `notifications/events/heartbeat` 刷新 cursor → `event` → `result`）；真实 stdio mock-mcp 测试确认看门狗不超时（elapsed < 3s、errors 为空）、收到 `mcp-hb-evt-1`、cursors 含 `hb-4`/`hb-done`。
- [x] **Code Mode 词法扫描器 + 语法校验**：
  - `src/agent/automations.ts` 新增 `tokenizeJsForTools`：跳过行/块注释、单双引号字符串、正则字面量（表达式起点/运算符启发式、字符类/转义/flags）、模板字面量与 `${...}` 递归表达式；拒绝 `\uXXXX` 转义标识符绕过。
  - 重写 `scanCodeToolPaths` 基于 token：`tools` 非属性访问时必须紧邻 `. name (`；允许注释分隔 token（`tools /*c*/ . read_file (`）与模板表达式静态调用；拒绝 `?.`/下标/赋值/`.call`/未知工具；`fetch`/`Bun` 裸标识符拒绝。
  - `validateAction` 创建/更新时用 `vm.Script` 包裹校验语法（`code action 语法错误`）；模板表达式内静态 `tools.read_file(...)` 授权并在子进程/回退沙箱真实执行（`head:EDITED` 断言）。
- [x] **Chrome headless 复跑**：`npm run probe:web:browser` 继续 PASS（Chrome/159.0.8154.113，mock 后端）。

### Batch 22 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 281/281（automations 13：新增 truncated/replay 续拉、heartbeat 续订、模板/正则/转义/语法校验） |
| `npm run probe:web` | ✓ 全部通过（含 O4、R1–R7） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks |
| `npm run probe:web:browser` | ✓ PASS（Chrome/159.0.8154.113，mock 后端） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（poll + push + cursor） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**（环境无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`；用户配置付费 provider 密钥需明确授权/凭证；真实终端通知/焦点仍待人工复核）。MCP poll 分批续拉上限 20 批且未产生显式 truncated 心跳事件/UI 提示；cursor 文件锁超时放弃落盘；Code Mode 扫描为加强词法器（非完整 JS AST 解析器，未覆盖标签模板/复杂正则歧义等语法边界），工具目录仍限 5 个文件工具（无 MCP/网络/权限全工具目录），进程级隔离仅 Node ≥22（Electron/bun/低版本回退加固同进程 vm）；自定义通知音效、Anthropic 引用全量 prepass 仍未实现；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；Code Mode 完整 AST 与全工具目录、自定义通知音效、Anthropic 引用 prepass。

## 五之二十一、Batch 23（2026-12-27）：Attention 提示音·Anthropic 引用 prepass·MCP 镜像头重试与游标检查点·Code Mode 模块导入拦截

> 上游源码依据：OpenCode `packages/tui/src/attention.ts`（`attention.sound/volume/sounds`、`BUILTIN_SOUNDS` 事件名 `default/question/permission/error/done/subagent_done`、`soundVolume`/`focusSkip`、通知 `when` 默认 blurred 与音效 `when` 默认 always、`{ ok, notification, sound, skipped }` 结果）；OpenCode `packages/core/src/mcp/client.ts`（`HEADER_MISMATCH=-32020` 后 `listEvents()` 重试一次、`EVENT_STREAM_REJECTED`、`PollResult.active{ cursor, truncated }` + 逐事件 cursor + 批次尾 heartbeat 检查点、`events/stream` 超时/terminated 语义）；DeepSeek chat-demo `src/services/chat/view.ts`（`SourceRegistry` prepass：按 `server_tool_use` 配对结果，搜索结果全登记、`web_fetch_tool_result` 仅 `block.kind === 'deep_search'` 登记）；OpenCode `packages/codemode/src/codemode/scan.ts`（禁止 `import`/`require` tools 与动态模块加载）。

- [x] **Attention 提示音（OpenCode attention 对齐）**：
  - `src/config/index.ts` `attention` 新增 `sound`（默认 false，opt-in）、`volume`（0..1 默认 0.5）、`sounds`（按事件名覆盖音频文件）；导出 `AttentionSoundName`/`ATTENTION_SOUND_NAMES` 并解析夹取音量；`config.schema.json`/`omni.example.jsonc` 同步。
  - `src/output/terminal-notify.ts` `createTerminalAttention`：`attentionSoundNameForKind` 映射 done/permission/question/error/subagent_done；单事件 `notification:false` 与 `sound:false | { name, when }` 覆盖；通知按 `condition`，音效默认 always；自定义文件经 `playSoundFile`（macOS `afplay -v` / Linux `paplay --volume` / Windows SoundPlayer）后台播放，缺省回退终端 BEL；返回 `{ ok, notification, sound, sent, method?, soundName?, skipped? }`；空消息 skipped `empty`。
  - TUI/mini/console 共用（TUI/mini 注入 focus 状态）；`terminal-notify.test.ts` 7 用例覆盖音效映射/音量夹取/覆盖/BEL/空消息/既有通知协议。
- [x] **Anthropic 引用 prepass 对齐（DeepSeek view.ts）**：
  - `src/agent/anthropic.ts` 维护 `serverUseById`，结果块按配对 `server_tool_use.kind` 判定来源登记：`web_search_tool_result` 的 http(s) 结果全部登记；`web_fetch_tool_result` 仅配对 use 的 `kind === 'deep_search'` 登记（结果块缺 `kind` 时仍正确；open_page/read_link 不登记）。
  - `web/app.js` server 侧 `web_open`（实时 result 与历史回放）不再追加引用来源 `area.sources`，来源编号与 DeepSeek SourceRegistry prepass 一致（搜索结果/deep fetch 先行）。
  - `anthropic.test.ts` 新增配对 prepass 测试（a=1,b=2,deep=3；open_page 不登记；citation 顺序 3/4/2/5；非 http ignored）。
- [x] **MCP 镜像头不匹配重试 + active/truncated + 游标检查点**：
  - `src/tools/mcp.ts` 新增 `McpProtocolError`（保留 JSON-RPC error.code）与 `mcpErrorFromJsonRpc`，stdio pending/subscription、HTTP JSON/SSE、HTTP subscription 统一抛错；`listEvents` 全部分页成功后整体替换 `knownEvents`（移除下架事件类型）；`pollEvents`/`openEventStream` 捕获 `-32020` 后 `refreshEventListForRetry` 重新 `events/list` 校验事件仍声明目标 delivery 并重试一次。
  - `openEventStream` 新增 `onActive({ cursor, truncated, heartbeatMs })`；`terminated` 通知标记并 abort，`done` 返回 `error`；`McpServerEvents.stream` 类型透传。
  - `src/agent/mcp-events.ts` 新增 `onActive` 回调（每轮首帧/truncated 提示可能跳过事件；上游语义 `active.cursor`：有事件时保持输入 cursor）；poll 分批改为逐事件游标检查点（非末事件沿用旧 cursor、末事件新 cursor，事件交付/过滤后再落盘；批次结束 heartbeat 检查点），避免先推进游标后处理导致崩溃丢事件。
  - `scripts/mock-mcp.mjs` 新增 `job.mismatch`（poll 首调 -32020 后重试成功）与 `job.mismatchpush`（stream 首调 -32020 后重试成功）；`automations.test.ts` 14（真实 stdio 重试 + fake 2 事件 truncated/active.cursor/游标落盘）。
- [x] **Code Mode 模块导入拦截**：
  - `src/agent/automations.ts` 字符串 token 保存解码值（`decodeJsStringSource` 处理 `\uXXXX`/`\xXX`/常见转义）；扫描拒绝 `import`/`require` `"tools"`（含 `\u0074ools` 转义）与非字面量/动态 `import`/`require`（对齐上游禁止加载 tools/计算模块名）；普通字面量模块不误伤。
  - 单测补充 8 类非法导入与 `other-module`/`tools-helper` 不误判。

### Batch 23 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 285/285（terminal-notify 7、anthropic 11、automations 14） |
| `npm run probe:web` | ✓ 全部通过（含 O4、R1–R7） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks |
| `npm run probe:web:browser` | ✓ PASS（Chrome/159.0.8154.113，mock 后端，page/console errors 空） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（poll + push + cursor） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置付费 provider 需明确授权/凭证；真实终端 OSC9/OSC777/焦点/提示音仍待人工复核。Attention 提示音自定义文件经系统播放器异步 detached 播放（fire-and-forget，无内置 OpenCode 音效资源包；BEL 回退受终端自身铃声设置影响）；Anthropic prepass 为流式等价实现（服务器结果块先于正文到达时编号与上游一致，极端交错场景无法回溯已流式输出文本；Web 端仍保留客户端 `web_fetch`/`web_search` 来源登记）；MCP `-32020` 仅重试一次、poll 批次上限 20 且未按 `nextPollMs` 精确 sleep、push 收到 terminated 后返回 error 的重连退避依赖轮询间隔；Code Mode 仍为词法级扫描非完整 JS AST，工具目录仍 5 个文件工具，进程级隔离仅 Node ≥22（其余回退加固 vm）；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；Code Mode 完整 AST 与全工具目录（含 MCP/网络/权限边界）、自定义通知音效资源包、Anthropic 全量离线 prepass / Web 引用来源面板统一。

## 五之二十二、Batch 24（2026-12-27）：Code Mode acorn AST·Node≥20 隔离、Attention 内置音效包、MCP nextPollMs 调度·退避·游标保护、Anthropic/Web 引用单注册表

> 上游源码依据：OpenCode `packages/codemode/src/codemode/scan.ts`（acorn AST、`scanProgram` 作用域与 globals/modules 收集、静态点链/静态字符串下标、遮蔽 tools 忽略、import/require tools 拒绝）与 `packages/codemode/test/scan.test.ts`；`packages/core/src/mcp/client.ts` poll `sleep(Math.max(POLL_INTERVAL_FLOOR_MS=3000, result.nextPollMs))`；`packages/core/src/mcp/event-stream.ts` `reopen`（1s 指数退避→30s、jittered）与 `packages/core/src/mcp/index.ts` `followEvents`（`SEEN_EVENTS=100`、`MAX_CURSOR=4096`、active 重置退避）；OpenCode `packages/tui/src/attention.ts` `BUILTIN_SOUNDS` 六类内置音效候选与 `soundCandidates`；DeepSeek `view.ts` SourceRegistry prepass。

- [x] **Code Mode 完整 JS AST 扫描（acorn）**：
  - 新增直接依赖 `acorn@^8.19.2`（对齐上游使用 acorn）；新增 `src/agent/code-mode-scan.ts`：解析完整 JS AST（`allowReturnOutsideFunction`/`allowAwaitOutsideFunction`/`allowImportExportEverywhere`），提取静态 `tools.<path>(...)`（点链、静态字符串下标、嵌套调用首见顺序、模板 `${}` 表达式），返回 `tools/globals/modules/error`，带源码行列错误与 16 条扫描结果缓存。
  - 作用域分析：函数参数/块/for·for-in·for-of/switch/class static block/catch 遮蔽的 `tools` 忽略（对齐上游 `scan.test.ts` 遮蔽用例）；拒绝转义标识符（`\u0074ools`）、动态下标、可选链、`.call/.apply/.bind`、别名/传递 tools、import/require tools 与动态模块名；`fetch`/`Bun` 自由全局仍按 Omni automation 能力边界拒绝。
  - `src/agent/automations.ts` 删除词法扫描器（`tokenizeJsForTools`/`stripJsNonCode`），`scanCodeToolPaths` 改调用 `scanCodeModeProgram` 并校验 5 工具目录；`validateAction` 保留 `vm.Script` 包装调用语法校验（AST 解析错误返回 `code action 语法错误`）。
  - `src/agent/automation-code-sandbox.ts`：进程级隔离扩展到 Node ≥20（20/21 `--experimental-permission`，≥22 `--permission`；标志不支持/启动失败返回 null 回退加固 vm）。
  - `automations.test.ts` 15：新增静态下标调用、嵌套 first-seen 顺序、作用域遮蔽、动态/可选链/别名拒绝、模板表达式扫描。
- [x] **Attention 内置音效资源包**：
  - `src/output/terminal-notify.ts` 新增纯代码合成 16-bit mono PCM WAV 六类音色（`default/done` 上行双音、`question` 三连上行、`permission` 双脉冲、`error` 下行低音、`subagent_done` 轻快高音），落盘 `$OMNI_ATTENTION_SOUND_DIR` 或 `os.tmpdir()/omni-attention-sounds-<uid>` 并幂等复用（`ensureBuiltinAttentionSound`/`attentionSoundDir`）。
  - 配置自定义文件不存在时回退内置资源（OpenCode `soundCandidates` 语义），内置/播放器不可用时回退 BEL；`terminal-notify.test.ts` 8（新增内置 WAV 头/16-bit mono/大小/幂等/独立音色/自定义缺失回退/BEL 回退）。
- [x] **MCP poll nextPollMs 调度 + stream 退避/去重/游标保护**：
  - `src/agent/mcp-events.ts` 新增 `now()` 与 `pollIntervalFloorMs` 选项、按 (server,event,args) 的 `nextPollAt`：批次结束记录 `now()+max(3000, nextPollMs)`，未到期跳过轮询，错误按间隔下限退避（对齐上游 poll sleep）。
  - `events/stream` 重连退避：已确认 active 时重置为 1s，指数翻倍至 30s 并 ±20% 抖动（对齐 upstream reopen）；按 key 去重最近 100 个 `eventId`（重放旧游标重复投递跳过并推进游标）；poll/stream 统一 4096 字节游标上限（超大游标拒绝/忽略；持久化超大旧游标回退 null）。
  - `automations.test.ts` 15：新增 `nextPollMs=10000` 未到期跳过/到期恢复、`nextPollMs=0` 按 3000ms 下限、超大游标拒绝与旧游标回退 null；既有 poll/listVersion 测试改用可注入时钟推进 3000ms。
- [x] **Anthropic/Web 引用来源单一 prepass 注册表**：
  - `src/agent/anthropic.ts` `mapServerToolUseToOmni` 为 open_page/find_in_page/read_link 的 args 透传 `kind`（供 Web 判定 deep_search 抓取）。
  - `web/timeline.js` 新增 `collectServerCitationSources(blocks)` 实现 SourceRegistry prepass（配对 server_tool_use：搜索结果全登记；`web_fetch_result` 仅配对 `use.kind === 'deep_search'` 登记；open_page/find/read_link 不登记；非 http(s) 忽略）。
  - `web/app.js` 历史回放 `serverTools` 先调用预登记来源再渲染步骤与正文角标；实时 `web_open` 仅 `args.kind === 'deep_search'` 时登记抓取来源。
  - `src/web/timeline.test.ts` 新增 prepass 单测；`scripts/probe-web-ui.cjs` 历史引用角标用例扩展 deep_search 抓取来源（citation:2 指向 deep 页且不包含 open_page URL）。
- [x] **bundle 校验**：`npm run bundle`（bun 1.3.5 打包 acorn 等 293 modules → dist/omni.cjs 4.15MB）✓。

### Batch 24 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 288/288（automations 15、terminal-notify 8、anthropic 11、timeline 4） |
| `npm run probe:web` | ✓ 全部通过（含 O4、R1–R7） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks（历史引用 prepass deep_search 来源断言） |
| `npm run probe:web:browser` | ✓ PASS（Chrome/159.0.8154.113，mock 后端，page/console errors 空） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（poll + push + cursor） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run bundle` | ✓（bun 1.3.5，293 modules，dist/omni.cjs 4.15MB） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置付费 provider 需明确授权/凭证；真实终端 OSC9/OSC777/焦点/提示音仍待人工复核。Code Mode 解析器支持 JS（非 TypeScript 类型标注，`vm.Script` 仍为 JS），工具目录仍限 5 个文件工具（无 MCP/网络/shell 全工具目录；fetch/Bun 仍禁止），进程级隔离 Node 20/21 experimental 权限模型不可用/Electron/bun 仍回退同进程加固 vm；Attention 内置音效为程序合成短音（非 OpenCode 原始音频资源）经系统播放器异步 detached 播放（fire-and-forget；播放器 ENOENT 无法同步回退 BEL，仅在音效生成/播放器同步抛错时回退）；MCP nextPollMs 依赖 poller tick 粒度、stream 退避抖动未做精确耗时断言；Anthropic prepass 流式极端交错仍无法回溯已输出正文，客户端 `web_fetch`/`web_search` 来源仍独立登记；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；Code Mode 全工具目录（MCP/网络/权限授权）与 TypeScript 语法支持、MCP poll truncated 显式心跳事件、Anthropic 全量离线 prepass 统一客户端来源。

## 五之二十三、Batch 25（2026-12-27）：Code Mode TypeScript 擦除 + MCP 工具桥/异步执行器

> 上游源码依据：OpenCode Code Mode（TypeScript 源码经 psychoscript `typescript: true` 解析擦除后执行；`tools.<name>(...)` 可调用已注册工具含 MCP tools，调用通常 `await tools.x(...)`；工具匹配/授权在创建时解析，运行失败为 unavailable）；Omni 既有 MCP 发现（`McpServerHandle.tools` 已按 enabledTools/disabledTools 过滤）与 automation executor/scheduler 链。

- [x] **Code Mode TypeScript 语法支持**：
  - 新增直接依赖 `sucrase@^3.35.1`；`src/agent/code-mode-scan.ts` 新增 `compileCodeAction(code)`：包装为 `(async function(input){"use strict"; ...})` 后 `transform(..., { transforms: ['typescript'], disableESTransforms: true, keepUnusedImports: true }).code` 擦除 type/interface/泛型/`as` 断言等 TS 语法；用 acorn（`allowReturnOutsideFunction`/`allowAwaitOutsideFunction`/`allowImportExportEverywhere`）定位并切出函数体 JS；编译缓存 16 条；保留 `\u0074ools` 等转义标识符原样供扫描拒绝。
  - `scanCodeModeProgram` 对编译后 JS 做 AST 扫描；`validateAction` 用编译后 JS + async 包装做 `vm.Script` 语法校验；`runCodeAutomationAction`/`runCodeAutomationActionAsync` 均执行编译后 JS。
  - `automations.test.ts` 新增 TS `type`/`interface`/参数/返回值注解/`as` 断言真实执行断言（读取文件返回 `hello-ts`）。
- [x] **MCP 工具桥（显式白名单 + 异步子进程协议）**：
  - `src/tools/mcp.ts` 新增 `createMcpCodeToolInvoker(getHandles)`（仅匹配 handles.tools，未找到/异常返回 `错误：...` 文本）与 `listMcpCodeToolNames(handles)`。
  - `src/agent/automations.ts`：`AutomationExecutor.codeMcpTools`；`AutomationOptions.allowedMcpTools`；`isMcpCodeToolName`；`scanCodeToolPaths(code, { allowedMcpTools, allowMcpPattern })`（创建/更新校验白名单，运行期按 MCP 名称模式扫描后交 executor 决定可用性）；新增 `runCodeAutomationActionAsync(action, record, event, { invokeTool })`（`executeAction` 使用）：扫描含 MCP 工具且无 `invokeTool` → 返回 `MCP 工具不可用`；含 MCP 工具且环境无法进程隔离 → 明确错误；否则走 `runCodeInIsolatedChildAsync`；同步 `runCodeAutomationAction` 仍拒绝 MCP 名称（`MCP 工具需要异步调度器执行`）。
  - `src/agent/automation-code-sandbox.ts`：子进程 runner 改为 `readline` JSON 行协议（首行 payload，后续 `{type:'call_result'}`）+ async vm 包装（支持 `await`）+ `bridgedTool(name)`（返回 Promise，向 stdout 写 `{type:'call', id, name, args}`，等待宿主回写）；`runCodeInIsolatedChildAsync` 用 `spawn`（保持 Node Permission Model `--allow-fs-read/write`），父进程处理 `call` → `invokeTool` → `call_result`，最终 result 行解析；超时 kill/启动失败回退 null。同步 runner 仍用 `spawnSync` + 首行 payload。
  - 接线：Web `automationExecutor.codeMcpTools = createMcpCodeToolInvoker(() => runOpts.mcpHandles ?? [])`，`POST /api/automations` 传 `allowedMcpTools: listMcpCodeToolNames(runOpts.mcpHandles ?? [])`；TUI 本地 executor 在 `deps.getMcpHandles` 提供时接线、`/automations add ... code` 传 `ctx.mcpHandles` 工具名；daemon `createDaemonAutomationExecutor({ getMcpHandles })` + `daemonHandles` 闭包在 `connectDaemonMcp` 后赋值（`--once`/前台均生效）。
  - 测试：`automations.test.ts` 16（创建期无白名单/部分白名单拒绝；真实 stdio mock-mcp `discoverMcpServers` + `createMcpCodeToolInvoker`，TS + `await tools.mockmcp_ping({})` + `await tools.mockmcp_add({a:2,b:3})` 执行得到 `{pong:'mcp-pong', sum:'5'}` 与日志 `ping:mcp-pong`；无桥失败提示；缺失工具/宿主异常返回错误文本）；`probe-automations-daemon.ts` 新增 `mcp-tool-code`（daemon `--once` 连接 mock-mcp 后 code action `await tools.mockmcp_ping({})` 成功并落盘 state）。
- [x] **回归**：`npm run bundle`（bun 1.3.5，含 acorn+sucrase，`dist/omni.cjs` 4.75MB）✓。

### Batch 25 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 289/289（automations 16：新增 TS/MCP 工具桥断言） |
| `npm run probe:web` | ✓ 全部通过（含 O4、R1–R7） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks |
| `npm run probe:web:browser` | ✓ PASS（Chrome/159.0.8154.113，mock 后端，page/console errors 空） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（含 daemon `--once` MCP 工具 code action `await tools.mockmcp_ping({})`） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run bundle` | ✓（`dist/omni.cjs` 4.75MB） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置付费 provider 需明确授权/凭证；真实终端 OSC9/OSC777/焦点/提示音仍待人工复核。Code Mode TypeScript 由 sucrase 擦除语法不做类型检查（不支持 `namespace`/装饰器等 sucrase 边界外的 TS 特性需验证）；MCP 工具桥仅对创建/更新时 `allowedMcpTools` 且运行期 executor 已发现 handles.tools（enabled/disabled 已过滤）生效，实际调用 `tool.execute` 未走交互式 Safety/审批上下文；MCP 工具需 Node ≥20 进程隔离（20/21 experimental 权限模型不可用/Electron/bun 回退 vm 时明确报错不支持桥）；同步 `runCodeAutomationAction` 不支持 MCP；`fetch`/`Bun`/shell 全工具目录仍未开放；Anthropic 流式 prepass 极端交错与客户端来源独立登记边界未变；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；MCP 工具调用接入 Safety/Permission 上下文、Code Mode 剩余工具目录（网络/shell 权限模型）与 TS 特性边界；Anthropic 离线 prepass 统一客户端来源。

## 五之二十四、Batch 26（2026-12-27）：Code Mode webfetch/execute 权限·沙箱逃逸加固·MCP Safety 无人值守闸门

> 上游源码依据：OpenCode Automation/Code Mode 创建期工具与扩展授权（`authorize` 解析 actions：`fetch`→`webfetch`、Bun→read/edit/external_directory；运行期 deny 规则仍生效、scoped ask 仍需人工）；OpenCode `packages/codemode` 对 globals/modules 的静态收集与 unsupported/dynamic 拒绝；Node Permission Model 默认限制 fs/child_process/network（Node 26 网络需 `--allow-net`）。

- [x] **Code Mode 显式权限模型（webfetch / execute）**：
  - `AutomationCodeAction.permissions?: AutomationCodePermission[]`（`'webfetch' | 'execute'`）；`normalizeAction` 保留字符串数组、`validateAction` 拒绝未知权限（`未知 code action 权限`）。
  - `scanCodeToolPaths(code, { permissions })`：`fetch` 仅 `webfetch` 允许（否则 `禁止使用 fetch（需在 action.permissions 中声明 "webfetch"）`）；`tools.run_command` 加入 `AUTOMATION_CODE_TOOL_NAMES`（拆分 `AUTOMATION_CODE_FILE_TOOL_NAMES`）且仅 `execute` 允许（否则报错需 execute）；Bun 仍禁止。
  - 同步 `runCodeAutomationAction` 遇到 fetch/run_command/MCP 明确要求异步调度器；`runCodeAutomationActionAsync` 支持三者；回退 vm 环境对 fetch/MCP 明确报错，run_command 在回退 vm 亦支持（显式 execute 授权）。
- [x] **网络/命令执行边界与沙箱加固**：
  - `automation-code-sandbox.ts` `childArgs`：webfetch 且运行时支持 `--allow-net` 时追加（Node 26 Permission Model 网络限制）；`runCodeInIsolatedChildAsync` 透传 `permissions`。
  - 子进程 runner 改为 vm 领域闭包预置：`__omniSyncBridge`（文件工具同步返回字符串）、`__omniAsyncBridge`（MCP/run_command 经回调传回字符串）、`__omniFetchBridge`（宿主执行 http(s) fetch：15s 超时、1MB 截断、method/headers/body、返回 JSON 字符串；vm 侧生成 response-like `{ok,status,statusText,url,headers.get,text,json}`）；闭包捕获宿主函数后 `delete globalThis.__omni*Bridge`，宿主函数/宿主 Promise 不直接进入用户代码，阻止 `tools.x.constructor('return process')`、`fetch(...).text.constructor(...)` 逃逸。
  - 回退 vm 同样引入 `buildVmToolPrelude`（隐藏 `__omniSyncBridge`，仅暴露 vm 领域 `tools`），修复既有宿主函数直传逃逸面；`run_command` 宿主执行 `runCommandHost`（shell -c、cwd=automation.directory、超时/1MB/4000 字符截断、失败文本带 `错误：` 与 exit/signal 信息）。
  - 测试：automations 17 新增 fetch/run_command 权限校验与真实本地 HTTP server fetch（200/net-ok、headers、status/ok）、fetch 响应 constructor 逃逸被 blocked、run_command `printf cmd-ok` 与失败 exit 3 输出、`globalThis.tools.list_directory.constructor('return process')()` 被 blocked 且正常文件工具仍可用。
- [x] **MCP code 工具接入无人值守 Safety 闸门**：
  - 新增 `src/safety/automation.ts`：`createAutomationToolGate(getConfig)`（`normalizeAutomationPermissionTier` 默认 safe；复用 Safety：policy 分级 + per-tool approvalMode + dangerousPatterns + auditLog；无人值守 requestApproval 一律返回拒绝并附说明 `自动化无人值守运行不进行交互审批…`）；`AutomationToolGate` 类型。
  - `createMcpCodeToolInvoker(getHandles, { gate })`：工具执行前调用 gate，拒绝/异常返回 `已拦截：…` 文本且不执行工具。
  - 接线：Web `createAutomationToolGate(() => runOpts.cfg)`；TUI 本地 executor `getSafetyConfig`（interactive 传 `() => runOpts.cfg`）；daemon `getSafetyConfig`（`() => loadConfig({}, directory ?? process.cwd())`）。
  - 测试：read 档位拒绝非 readOnly MCP 工具（原因含“只读”）/放行 `readOnly:true`；safe 档位 `approvalMode:'approve'` 放行、`approvalMode:'prompt'` 被无人值守拒绝（原因含“无人值守”）且工具未执行；gate 抛异常 fail-safe 返回 `已拦截：审批闸门异常`。
- [x] **回归**：`npm run bundle` ✓（`dist/omni.cjs` 4.77MB）。

### Batch 26 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 290/290（automations 17：新增 fetch/run_command/逃逸加固/MCP 闸门） |
| `npm run probe:web` | ✓ 全部通过（含 O4、R1–R7） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks |
| `npm run probe:web:browser` | ✓ PASS（Chrome/159.0.8154.113，mock 后端，page/console errors 空） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（含 daemon `--once` MCP 工具 code action） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run bundle` | ✓（`dist/omni.cjs` 4.77MB） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置付费 provider 需明确授权/凭证；真实终端 OSC9/OSC777/焦点/提示音仍待人工复核。Code Mode `webfetch`/`execute` 为 action.permissions 显式创建期授权，未接入交互审批 UI/config permission 规则/审计；`run_command` 无命令内容/目录外路径安全限制（cwd 固定 automation.directory、超时/输出截断，显式 execute 授权后类似 shell action 能力）；MCP Safety 闸门无人值守审批一律拒绝（无远程/交互审批通路）；fetch 仅在 Node ≥20 隔离沙箱且运行时支持 `--allow-net`/无网络限制时可用（Node 26 已验证；旧版本/回退 vm 明确拒绝）；TypeScript 仍仅 sucrase 擦除不做类型检查；Anthropic 流式 prepass 极端交错与客户端来源独立登记边界未变；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；Code Mode webfetch/execute 接入 Safety 权限/审计与审批上下文、Anthropic 客户端来源与离线 prepass 统一、MCP truncated 显式心跳事件。

## 五之二十五、Batch 27（2026-12-27）：Code Mode Safety 审批/审计上下文、Anthropic/Web 引用单注册表闭环、MCP poll 显式 heartbeat

> 上游源码依据：OpenCode Automation 运行期权限（创建后 deny 仍生效、scoped ask 仍需人工、unattended 允许 catch-all；工具调用逐次进权限/审计）；DeepSeek chat-demo `view.ts` 单一 SourceRegistry（服务端来源 prepass + joinTextBlocks citation 追加 + `answer.markdown` 角标索引严格对应 `view.sources`）与 `reply.ts` 服务端 block/citation 持久化；OpenCode `packages/core/src/mcp/client.ts` poll 消息流（active/truncated → events → 每批 heartbeat 检查点，payload filter 丢弃末事件仍提交 result.cursor）。

- [x] **Code Mode webfetch/execute 纳入 Safety 权限/审批/审计上下文**：
  - `src/safety/automation.ts`：`createAutomationToolGate(getConfig, { requestApproval?, summarize? })`；缺省摘要 `run_command` 为 `$ command`（审计可读），缺省审批返回拒绝+无人值守说明；可选注入自定义审批回调。
  - `src/agent/automations.ts`：`AutomationExecutor` 新增 `codeToolGate` / `codeApproval`；`executeAction` 缺省构造 safe gate 并传入 `runCodeAutomationActionAsync`；fetch 在子进程启动前以伪工具 `web_fetch`（approvalMode auto，read 档位硬拒）过 gate；`run_command` 每次宿主调用以实际 args 过 gate（危险命令/`dangerousPatterns` 需审批，拒绝返回 `已拦截：…` 且不执行）；Web/TUI/daemon 创建共享 gate 同时用于 `codeToolGate` 与 `codeMcpTools` invoker gate。
  - 新增 `src/safety/automation.test.ts`（safe 归一化、run_command 摘要与 XDG 临时 `audit.log` 落盘、默认无人值守拒绝、自定义 requestApproval feedback/allow、read 档位拒绝 web_fetch）；`automations.test.ts` 扩展 fetch read 拒绝与自定义危险模式拒绝/审批放行断言（测试 gate 设 auditLog:false 避免污染）。
- [x] **Anthropic/Web 引用来源单一注册表闭环（含客户端来源统一）**：
  - `src/output/types.ts` 新增可选 `onCitation`；`loop.ts` 在 Anthropic 流回调 `onCitation`（仅 http(s)）转发到 `output.onCitation` 并把 `assistantMsg.citations`（url/title）持久化；`messages.ts` `NON_STANDARD_FIELDS` 增加 `citations`（回传模型前剥离；Anthropic 协议 preserve serverTools 不变）。
  - `src/web/events.ts` 事件联合新增 `citation`；`WebOutput.onCitation` 广播 `{sessionId,url,title}`；`web/app.js` SSE 白名单加入 `citation`，`bus.on('citation')` 在当前回答未完成时追加 `currentAssistant._sources` 并重绘（或登记到待建 reply area），确保早于正文 `[citation:N]` 标记。
  - 单一注册表：客户端 `web_search`/`web_fetch`（实时 + 历史）不再调用 `area.registerSources`（不参与 citation 编号；搜索来源面板仍独立展示）；`web/timeline.js collectServerCitationSources(blocks, citations)` 在服务端来源 prepass 后按 citation 顺序追加仅 citation 出现 URL；历史回放支持仅 `citations` 无 `serverTools` 的消息，先预登记再渲染。
  - 测试/探针：`timeline.test.ts` 扩展 citations 参数/重复 URL 去重/非 http/无 serverTools；`mock-server.mjs` Anthropic 文本块新增 cite-only citation（服务端搜索结果 1..4 后编号 [citation:5]）；`probe-web.ts` R2 断言 SSE `citation` 两条 + 正文 `[citation:1][citation:5]`、R4 断言 `assistant.citations` 持久化两条、R5 断言第二轮请求不含 citations/cite-only URL；`probe-web-ui.cjs` 历史回放 `[citation:1][citation:2][citation:3]` 第 3 角标为 citation-only 来源。
- [x] **MCP poll 显式 heartbeat 检查点**：
  - `src/agent/mcp-events.ts` 新增 `onHeartbeat` 选项：每批事件处理并落盘游标后回调 `{ server, event, cursor, events, truncated, batch, initial }`；payloadSchema 过滤全部事件时仍提交/落盘 result.cursor 检查点（对齐上游）。
  - `automations.test.ts` 扩展：truncated 批次 heartbeat 断言；无效 payload 事件被过滤后 runCount=0、heartbeat 仍回调 `drop-c1` 且游标文件落盘 `drop-c1`。
- [x] **回归**：`npm run bundle` ✓（`dist/omni.cjs` 4.77MB）。

### Batch 27 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 292/292（automations 17、safety/automation 2、timeline 4） |
| `npm run probe:web` | ✓ 全部通过（R2/R4/R5 新增 citation SSE/持久化/剥离与 [citation:5] 断言） |
| `node scripts/probe-web-ui.cjs` | ✓ 81 checks（历史 citations 第 3 角标） |
| `npm run probe:web:browser` | ✓ PASS（Chrome/159.0.8154.113，mock 后端，page/console errors 空） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（含 MCP 工具 code action） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run bundle` | ✓（4.77MB） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置付费 provider 需明确授权/凭证；真实终端 OSC9/OSC777/焦点/提示音仍待人工复核。Code Mode 无人值守审批默认拒绝，`AutomationExecutor.codeApproval` 已可注入自定义审批但 Web/TUI 尚未提供交互审批 UI（审批上下文为可编程钩子）；webfetch/execute 仍需 action.permissions；TypeScript 仅 sucrase 擦除不做类型检查；MCP poll heartbeat/active 回调尚未接入 Web/TUI 缺口提示 UI；Anthropic 引用单一注册表现在覆盖 SSE citation 事件与历史 citations 持久化（客户端 web_search/web_fetch 来源退出 citation 编号，搜索面板保留）；真实计费后端与真实终端人工验收仍需用户凭证/授权；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；Web/TUI 接入 codeApproval 审批 UI；MCP heartbeat/truncated UI 提示；真实后端回归。

## 五之二十六、Batch 28（2026-12-27）：Code Mode 审批 UI 接线·MCP 缺口提示三端接入

> 上游源码依据：OpenCode Automation/权限交互（创建期授权 + 运行期需审批时走人工 UI，支持一次/记住/拒绝反馈；Web/Session 审批卡与 remember 语义）；MCP Events active/truncated 提示（服务端跳过事件时向用户暴露缺口，不在静默中丢事件）。

- [x] **Code Mode `codeApproval` 接入 Web/TUI 交互审批 UI**：
  - `AutomationExecutor` 新增 `codeGateConfig?: () => AutomationSafetyConfigLike | null | undefined` 与 `codeApproval?: (req, record?: AutomationRecord) => Promise<ApprovalResponse> | ApprovalResponse`；`executeAction` 按每 record `createAutomationToolGate(codeGateConfig, { requestApproval: codeApproval(req, record) })`（无 `codeToolGate` 时）；`runCodeAutomationActionAsync` 将 gate 作为第三参传给 `codeMcpTools`；`createMcpCodeToolInvoker` 支持 `gateOverride` 按次覆盖。
  - Web：`automationCodeConfig` 动态读取 `runOpts.permission ?? cfg.permission`（`/permission` 运行时切换即时生效）+ `auditLog`/`dangerousPatterns`；`codeApproval` → `pendingRegistry.addApproval(record.sessionId || automation:<record.id>, req)`：走既有 SSE `approval.request` / `/api/pending` 恢复 / `/api/sessions/:sid/approval` 响应（允许一次、本会话记住、拒绝并说明、feedback 回传）；`rememberSessionApproval` 使同工具同摘要后续自动放行。
  - TUI：`LocalAutomationDeps.requestApproval` 透传 `out.requestApproval`（TuiOutput 审批卡：y 一次 / a 本会话记住 / n 拒绝 / d 拒绝并说明；通知中心 permission 项）；`getSafetyConfig` 读取 `runOpts.permission ?? cfg.permission`。
  - daemon 无交互 UI，保持无人值守默认拒绝（`requestApproval` 缺省拒绝并说明）。
  - 测试/探针：`automations.test.ts` 19（新增 `createLocalAutomationExecutor` 接 requestApproval：ask 档位 run_command 审批允许执行、拒绝 feedback 返回 `已拦截：…` 且不执行）；`probe-web.ts` 新增 **O5**：ask 档位 → SSE `approval.request` → REST 允许一次执行 `probe-approval` → 拒绝并说明回传 `use safer` → 允许并本会话记住 → 第 4 次无新审批请求直接执行，端到端验证一次/记住/拒绝说明与会话记忆。
- [x] **MCP 事件流缺口提示接入 Web/TUI/daemon**：
  - `src/agent/mcp-events.ts` onActive info 增加 `source: 'poll' | 'push'`。
  - Web：`automationExecutor` 旁新增 `announceMcpGap`：当 `onActive.truncated` 时 `pushWebNotificationRecord({ category:'info', notifKey:'notif.mcpGap', notifParams:{server,event}, key:\`mcp-gap:\${server}:\${event}:\${cursor}\` })` 写服务端通知中心（落盘/跨 worker 同步）并广播 `notifications.updated`，同时 `emitEvent('mcp.gap', { server,event,cursor,source,truncated:true,text })`；`WebEventName` 增加 `mcp.gap`；`web/app.js` 中英 `notif.mcpGap`、SSE 白名单加入 `mcp.gap`，`bus.on('mcp.gap')` 弹 info toast 并在当前会话时间线推 `⚠` meta 行；通知中心由 `notifications.updated` 同步服务端记录。
  - TUI：`createLocalAutomationScheduler` 新增 `LocalAutomationSchedulerOptions.onGap`，poller `onActive.truncated` 转发 `onGap`；`interactive.ts` 传 `onGap`：`pushNotification(state, 'info', 缺口文案)` + `pushToast(...,'info')` + 时间线 `pushLine({ kind:'warn' })`。
  - daemon/CLI：`logGap` 对 truncated active 输出 `console.warn([mcp-events] 事件流出现缺口：server/event ...)`（`--once` 与前台均接线）。
  - 测试/探针：`automations.test.ts` 新增 `createLocalAutomationScheduler` 接 fake MCP handle truncated poll → `onGap` 收到 `{server:'mockmcp',event:'job.replay',cursor:'gap-c1',truncated:true,source:'poll'}`；`probe-web-ui.cjs` 新增 `mcp.gap` SSE → toast + meta 行检查（**82 checks**）；`probe-automations-daemon.ts` 新增 `mcp-gap`（`job.replay` truncated 回放，runCount=2，daemon 输出含 `事件流出现缺口：mockmcp/job.replay`）。
- [x] **回归**：`npm run bundle` ✓（`dist/omni.cjs` 4.77MB）。

### Batch 28 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 294/294（automations 19、safety/automation 2、timeline 4） |
| `npm run probe:web` | ✓ 全部通过（新增 O5 automations code action 审批 UI 端到端） |
| `node scripts/probe-web-ui.cjs` | ✓ 82 checks（新增 MCP 缺口 toast/时间线） |
| `npm run probe:web:browser` | ✓ PASS（Chrome/159.0.8154.113，mock 后端，page/console errors 空） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（含 job.replay 缺口日志与 MCP 工具 code action） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run bundle` | ✓（4.77MB） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置付费 provider 需明确授权/凭证；真实终端 OSC9/OSC777/焦点/提示音仍待人工复核。代码审批 Web 端通过 REST/SSE 探针（O5）与 DOM 交互卡组件既有探针验证，未做真实浏览器点击审批卡人工目检；Web 审批等待无超时（依赖客户端响应/重连 `/api/pending` 恢复）；TUI 审批卡复用 `TuiOutput.requestApproval`（现有交互探针覆盖），无独立自动化审批真实终端人工验证；mini/console 无本地 automation 调度器故未接 `onGap`；MCP 仅 truncated 缺口提示（普通 heartbeat 不提示）；TypeScript 仍仅 sucrase 擦除不做类型检查；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；真实浏览器审批卡人工目检；按需将缺口提示扩展到 mini/console。

## 五之二十七、Batch 29（2026-12-27）：真实 Chrome 审批/缺口 DOM 用例、Code Mode TS 边界

> 上游源码依据：OpenCode Code Mode psychoscript `typescript: true` 语义（"Models write TypeScript out of habit, so type-only syntax is erased instead of failing the run." —— 只擦除类型语法，不做类型检查）；Web/DeepSeek 审批卡真实 DOM 交互（一次/本会话记住/拒绝说明）。

- [x] **真实 Chrome headless 审批卡与 MCP 缺口 DOM 用例**：
  - `scripts/probe-web-browser.mjs` 扩展（真实 `omni web --local` + mock 后端 + CDP）：
    - `mcp.gap` SSE：`bus.emit('mcp.gap', ...)` 后断言 `#messages .meta-line` 含 `⚠ MCP 事件流出现缺口：mockmcp/job.replay（可能丢失事件）` 且 `#notifications .notify-text` 同步 toast；输出 `mcp-gap-smoke`。
    - 审批卡全流程：API 切 ask 档位创建会话 + automation（`run_command` execute 权限），触发事件后等待 `#interaction-stack .interaction-card.approval` 出现并真实点击：① `button.primary`（允许一次）→ state.out `browser-approval`、卡片消失；② 点“拒绝并说明” → 填 `.approval-feedback-input` = `浏览器拒绝说明` → 提交 → state.out `已拦截：用户拒绝了该操作，并说明：浏览器拒绝说明`；③ 点 `button.secondary-button`（本会话记住）→ 执行成功；④ 再次触发无审批卡且直接执行 `browser-approval`。输出 `approval-smoke`，恢复 permission，删除 automation。
    - 结果 `real-browser-check: PASS`、`page-errors: []`、`console-errors: []`。
- [x] **Code Mode TypeScript 边界单测（对齐上游）**：
  - `automations.test.ts` 20：新增 `Code Mode TypeScript 边界`：
    - `const n: number = 'not-number'` 类型不匹配仍执行（sucrase 擦除类型语法、不做类型检查，与 psychoscript 行为一致）；
    - `enum Color { Red, Blue }` 由 sucrase 展开为运行时（Color.Blue === 1）；`import type { Foo } from 'type-only-lib'` 被擦除；`satisfies { a: number }` 被擦除；
    - `@dec class A {}` 不被 sucrase 擦除 → 创建期 `vm.Script` 语法校验拒绝（`语法错误`）。
  - 文档明确“不做类型检查”为上游对齐行为而非差距。
- [x] **回归**：`npm test` 295/295、`probe:web:browser` 通过、bundle 4.77MB。

### Batch 29 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 295/295（automations 20、safety/automation 2、timeline 4） |
| `npm run probe:web` | ✓ 全部通过（含 O5 审批 UI） |
| `node scripts/probe-web-ui.cjs` | ✓ 82 checks |
| `npm run probe:web:browser` | ✓ PASS（Chrome/159.0.8154.113；新增 `mcp-gap-smoke`、`approval-smoke` 真实 DOM 点击；page/console errors 空） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（job.replay 缺口日志 + MCP 工具 code action） |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ 53 场景 / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run bundle` | ✓（4.77MB） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工（非 headless/非脚本模拟）目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置付费 provider 需明确授权/凭证；真实终端 OSC9/OSC777/焦点/提示音与真实 TUI 审批卡仍待人工复核；真实 Chrome 审批用例为 headless 自动化 CDP 点击（非人工目检）；mini/console 无本地 automation scheduler 故未接 `onGap`（CLI/daemon 路径已输出缺口日志）；Code Mode TypeScript 不做 tsc 类型检查为上游 psychoscript 对齐行为（非缺口）；Web 审批等待无超时（依赖客户端响应/`/api/pending` 恢复）；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；按需为 mini/console 增加本地 automation 调度/gap 提示。

## 五之二十八、Batch 30（2026-12-27）：Web 审批超时、mini/console 本地自动化与 MCP 缺口提示

> 上游源码依据：OpenCode Automation/权限交互的超时与取消语义（无人响应审批不应永久挂起；超时按拒绝回传说明）；TUI 本地 watcher 在 CLI 模式的对等扩展（本地 automation 调度 + 事件缺口提示）。

- [x] **Web 审批超时处理**：
  - `src/web/state.ts` `pendingRegistry.addApproval(sessionId, req, opts?: { timeoutMs?: number })`：`resolve` 包装清理 timer；超时仅当 `approvals.has(id)` 时删除并 emit `approval.resolved { sessionId, approvalId, allow:false, timeout:true, feedback:'审批等待超时（…s 未响应）' }`，随后 resolve `{ allow:false, feedback }`；REST `/approval` 与 `cancelPending` 正常 resolve/cancel 自动 clearTimeout；timer.unref。
  - `src/web/output.ts` `PendingRegistry` 接口增加可选 `opts` 参数；`src/web/server.ts` `automationApprovalTimeoutMs()` 读取 `OMNI_AUTOMATION_APPROVAL_TIMEOUT_MS`（缺省 120000ms，上限 24h），Web automation `codeApproval` 传入。
  - `src/web/state.test.ts` 新增 timeout 测试：30ms 超时 → 拒绝含“超时” feedback、`approvals` 清空、事件 `approval.resolved{timeout:true}`；及时 resolve 后等待超时不产生重复 timeout 事件。
- [x] **mini/console 本地自动化调度与 MCP 缺口提示**：
  - `src/cli/interactive.ts`：本地模式（`!runOpts.remote`）且 `listAutomations()` 存在 active 记录时启动 `createLocalAutomationScheduler`：
    - `getCurrentSessionId`（sessionPath）、`isBusy`（inTurn/续行缓冲）、`injectIdle`（`safePrompt(); rl.write(text+'\n')` 模拟提交）、`enqueueCurrent`（miniBuffer `enqueue(text,'queue')` / console `pendingConsoleAutomationPrompts` 定时 flush）、`getMcpHandles`、`getSafetyConfig`（运行期 `permission` 档位）、`requestApproval`（`out.requestApproval`）。
    - `onRun`：dim 输出自动化结果行；`onGap`：黄色 `⚠ MCP 事件流出现缺口：server/event（可能丢失事件 · cursor=…）` + `emitAttention(out, { kind:'error' })`；`runOpts.onMcpNotify` 转发 `emitMcpNotification`；退出 loop 后 `stop()`。
  - 现有 `scripts/feature-tests/mini.ts` 回归通过。
- [x] **回归**：`npm test` 296/296、`probe:web`/`probe-web-ui` 82/`probe:web:browser` PASS（approval-smoke/mcp-gap-smoke）/`probe:bot` 25/`probe-automations-daemon`/TUI probes/desktop 28/`bundle` 4.78MB。

### Batch 30 验证记录

| 验证项 | 结果 |
|---|---|
| `npm run typecheck` | ✓ |
| `npm test` | ✓ 296/296（state 7：新增 timeout/清理测试；automations 20） |
| `npm run probe:web` | ✓ 全部通过 |
| `node scripts/probe-web-ui.cjs` | ✓ 82 checks |
| `npm run probe:web:browser` | ✓ PASS（approval-smoke/mcp-gap-smoke，page/console errors 空） |
| `npm run probe:bot` | ✓ 25 项 |
| `npx tsx scripts/probe-automations-daemon.ts` | ✓（job.replay 缺口日志 + MCP 工具 code action） |
| `npx tsx scripts/feature-tests/mini.ts` | ✓ |
| `tui:snapshot` / `probe-tui-interactions` / `probe-tui-worktree-notify` / `probe-tui-custom-auto` | ✓ / ✓ / ✓ / ✓ |
| `npm run test:desktop` | ✓ 28/28 |
| `npm run bundle` | ✓（4.78MB） |
| `npm run web:sync` / `git diff --check` | ✓ |

**验证边界**：**真实 DeepSeek/Anthropic 兼容后端与真实终端人工（非 headless/非脚本模拟）目检仍未执行**——环境变量无 `OMNI_API_KEY`/`OPENAI_API_KEY`/`DEEPSEEK_API_KEY`，用户配置付费 provider 需明确授权/凭证；真实终端 OSC9/OSC777/焦点/提示音与真实 TUI 审批卡仍待人工复核。mini/console 本地自动化调度仅在本地模式且存在 active 自动化时启动（共享 Server 模式由服务端调度）；其空闲注入依赖 `rl.write`，当前以既有 mini 功能测试回归，未做 PTY 专项自动化触发人工验收；Web 审批超时默认 2 分钟（env 可配）；真实计费后端与真实终端人工验收待用户凭证/授权；未提交/推送。下一批：向用户请求真实 DeepSeek/Anthropic 凭证授权并做真实流验证、真实终端人工复核；按需补 mini PTY 自动化/gap 专项用例。

## 六、下一批（建议顺序）

> 2026-12-27 已完成其中部分：**Keymap/Leader 配置 + `/keymap` 捕获**（OpenCode keybinds 复刻）、**mini 转录查找/raw 与审批拒绝并说明**（Codex 复刻）、**Web 深度思考/智能搜索/消息编辑·重新生成/时间分组/思考标题**（DeepSeek chat-demo 复刻）、**Statusline/终端标题、模型 Picker 搜索/收藏/最近、mini 剪贴板图片、Web 搜索来源面板**（Batch 3）、**Web 继续生成/历史 ZIP、TUI 剪贴板图片与内联预览**（Batch 4）、**Web 消息版本分支**（Batch 5）、**TUI 转录查找/选区/语义复制/raw 与 Prompt Stash、服务端持久队列/Take Back**（Batch 6）、**跨端主题系统与即时预览**（Batch 7）、**TUI 模型 Picker 变体同选/Provider 过滤、Persistent Pending 队列、Web 附件卡片、ZIP 图片原件/分支树导出**（Batch 8）、**Web 回复步骤时间线/搜索状态、导出选项（MD/JSON + project/temp + Sanitize）、消息级 fork**（Batch 9）、**多问题提问工作流（ask_user questions / 逐题进度 / answers 矩阵 / TUI·Web·mini·Console·Server）与多决策审批（once/remember session/deny/deny+feedback）**（Batch 10）、**托管 Worktree（模块/TUI `/worktree`/Web API+面板）与通知分类/未读（TUI/Web）**（Batch 11）、**自定义命令/可执行插件、Automations、Web 时间线 Open/Find/ReadLink 页面级行**（Batch 12）、**Automations 时区/相位补跑、DeepSeek deep_search/image_search 时间线、mini 自定义命令真 PTY**（Batch 13）、**Web 会话级 cwd/worktree 独立绑定**（Batch 14）、**通知服务端存储与跨客户端同步**（Batch 15）、**Automations 独立守护进程/本地 TUI 后台调度/event·code action**（Batch 16）、**DeepSeek server_tool_use 事件流桥接 / Web 跨工作区会话与 worktree 删除保护 / 通知持久化·跨 worker·系统通知**（Batch 17）、**Anthropic citations·标题·子代理·跨协议 fallback / Automations MCP 自动订阅·code 工具授权·CRUD 锁 / TUI 终端通知·Web 任务栏徽标 / 真实 Chrome headless 探针**（Batch 18）、**MCP Events 扩展与 daemon 订阅 / mini·console 终端通知与焦点 / Electron 原生徽标与提示音**（Batch 19）、**Code Mode 进程级隔离·写工具 / MCP events/stream·游标持久化·x-mcp-header·Schema 校验**（Batch 20）、**MCP Events 心跳看门狗·maxAgeMs·游标跨进程锁·list_changed / Code Mode 正则扫描**（Batch 21）、**MCP truncated/hasMore 分批续拉·心跳续订 / Code Mode 词法扫描器·语法校验**（Batch 22）、**Attention 提示音 / Anthropic 引用 prepass / MCP -32020 重试·active/truncated·游标检查点 / Code Mode import·require 拦截**（Batch 23）、**Code Mode acorn AST·Node≥20 隔离 / Attention 内置音效包 / MCP nextPollMs·退避·游标保护 / Anthropic·Web 引用单注册表**（Batch 24）、**Code Mode TypeScript 擦除 · MCP 工具桥/异步执行器**（Batch 25）、**Code Mode webfetch/execute 权限·沙箱逃逸加固·MCP Safety 无人值守闸门**（Batch 26）、**Code Mode Safety 审批/审计上下文·Anthropic/Web 引用单注册表闭环·MCP poll 显式 heartbeat**（Batch 27）、**Code Mode 审批 UI 接线·MCP 缺口提示三端接入**（Batch 28）、**真实 Chrome 审批/缺口 DOM 用例·Code Mode TS 边界**（Batch 29）、**Web 审批超时·mini/console 本地自动化与 MCP 缺口提示**（Batch 30），详见第四/五/五之二/五之三/五之四/五之五/五之六/五之七/五之八/五之九/五之十/五之十一/五之十二/五之十三/五之十四/五之十五/五之十六/五之十七/五之十八/五之十九/五之二十/五之二十一/五之二十二/五之二十三/五之二十四/五之二十五/五之二十六/五之二十七/五之二十八节。以下保留未完成项：

> 1. **真实环境人工复核**：真实 DeepSeek 后端的 ReplyArea/搜索面板/citations 角标/Open·Find·ReadLink/deep_search 行/标题流验证（需用户提供或授权真实端点凭证）；真实浏览器人工目检（Chrome headless + mock 后端 smoke 已在 Batch 18 通过，仍需真实后端/人工视觉验收）；真实终端配色与 TUI 终端通知/共享 Server 模式 mini 自定义命令 PTY 回归。
> 2. **后续专项**：Code Mode 全工具目录（含 MCP/网络/权限授权）与完整 JS AST 静态扫描；MCP events 心跳看门狗/`maxAgeMs` 重放窗口/游标跨进程锁/`events/list` 刷新；自定义通知音效/音量与 TUI 任务栏实验协议；Anthropic 流引用编号全量 prepass 精确对齐（search/open 交错）；真实 DeepSeek 后端/真实终端人工复核（需用户凭证/授权）。

## 六（旧版保留项，见上节合并）

> 旧版下一批条目（Statusline/标题、Keymap、Transcript 查找、模型 Picker、持久队列等）已按上节状态迁移；以下保留原始列表供对照：
>
> 1. **TUI Statusline + Terminal Title**：消费 `statusline`/`terminalTitle` 策略并接入动态运行/待审批标题与退出恢复。
2. **TUI Keymap**：`tui.keymap` 配置（prefix/上下文/显式解绑/冲突校验）+ `/keymap` 捕获面板，兼容现有 `Ctrl+X` 默认绑定与 `Ctrl+P`。
3. **Transcript 查找、键盘选择与语义化复制**：全文搜索/匹配跳转、键盘选区、Markdown/HTML 语义复制、raw 模式；保留现有鼠标拖选与 OSC52 路径，区分 native 确认与未确认。
4. **模型 Picker**：搜索 `provider/model`、最近/收藏、Provider 分组、版本折叠、variant 联动；同步 TUI 与 Web 弹层。
5. **服务端持久队列 / Prompt Stash**：broker 协议与会话存储先落地，再接 TUI/Web/mini，保证双客户端只消费一次、断线续队列、Take Back 不覆盖草稿与跨会话 Stash。
6. **后续专项**：TUI 剪贴板图片读取/内联预览、多决策审批与多问题工作流、会话导出 MD/JSON 与消息级 fork、managed worktree、主题即时预览、通知分类/未读、自定义命令/可执行插件、Automations。
