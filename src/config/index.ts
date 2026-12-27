/**
 * 配置加载（参考 opencode 的配置体系）。
 *
 * 分层合并，优先级从低到高：
 *   默认值 → 全局配置(~/.config/omni/omni.json) → 项目配置(omni.json/omni.jsonc，cwd 向上找)
 *   → 自定义配置(OMNI_CONFIG / --config) → 环境变量 → CLI 参数
 *
 * 配置文件支持 JSON 与 JSONC（带注释、容忍尾逗号）。
 */
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOOK_EVENTS, type HookDefinition, type HooksConfig } from '../hooks/index.js';
import { setSecretRedaction } from '../agent/redact.js';
import type { PermissionTier } from '../safety/index.js';
import type { SandboxMode } from '../safety/sandbox.js';
import type { McpServerConfig } from '../tools/mcp.js';
import { parseJsonc } from './jsonc.js';
import { findInDir, findProjectConfig } from './discover.js';

/** Web 账号密码认证配置（单账号；口令只存 scrypt 哈希） */
export interface WebAuthConfig {
  /** 登录用户名 */
  username: string;
  /** scrypt 哈希：scrypt$N$r$p$salt$hash（base64url） */
  passwordHash: string;
  /** 会话签名密钥（base64url）；改密码/轮换后所有旧会话失效 */
  secret?: string;
  /** 会话有效期（天，1~365，默认 30） */
  sessionDays?: number;
}

/** 自定义命令配置（OpenCode ConfigCommand / Codex reusable prompt 对等） */
export interface CustomCommandConfig {
  template: string;
  description?: string;
  agent?: string;
  model?: string | { providerID?: string; model?: string; provider?: string; variant?: string };
  variant?: string;
  subtask?: boolean;
  subagent?: boolean;
}

/** OpenCode attention 音效事件名（subagent_done 用于子代理完成） */
export type AttentionSoundName = 'default' | 'question' | 'permission' | 'error' | 'done' | 'subagent_done';
export const ATTENTION_SOUND_NAMES: readonly AttentionSoundName[] = ['default', 'question', 'permission', 'error', 'done', 'subagent_done'];

export interface OmniConfig {
  /** 默认（活动）模型名：从 providers 分组里选一个模型（或环境变量 OMNI_MODEL） */
  model: string;
  /**
   * 端点兜底字段——**只由环境变量填充**（OMNI_BASE_URL / OMNI_API_KEY），
   * 配置文件不再解析顶层 baseURL/apiKey/userAgent（端点与密钥只认 providers 分组）。
   * 保留字段：环境变量是运行时覆盖层，缺省字段时回退到它。
   */
  baseURL?: string;
  apiKey?: string;
  maxSteps: number;
  /** 自定义 User-Agent（部分网关的 WAF 会拦截 SDK 默认 UA，可在 providers 分组里配置绕过） */
  userAgent?: string;
  /** 是否在终端展示思考过程（默认 true；关闭后仍会落盘 .omni/last-thinking.md） */
  showThinking: boolean;
  /** 是否在界面展示成本估算（Web 状态行/回合 footer；默认 true；关闭只隐藏显示，不停累计） */
  showCost: boolean;
  /**
   * 安全护栏权限分级：full（直通，任意命令含危险命令）/ safe（危险命令询问）/ ask（全部询问）/ read（只读）。
   * 默认 safe——危险命令不直接拦截，改为询问用户，用户允许后执行。
   */
  permission: PermissionTier;
  /** 是否写审计日志（~/.config/omni/audit.log；默认 true） */
  auditLog: boolean;
  /** 是否加载项目记忆 AGENTS.md（跨会话共享；默认 true） */
  agentsFile: boolean;
  /** 是否加载全局记忆 ~/.config/omni/AGENTS.md（跨项目共享；默认 true） */
  globalAgentsFile: boolean;
  /** 会话结束时把新表达的偏好自动追加进全局记忆（默认 true） */
  autoMemory: boolean;
  /** 长对话摘要压缩：消息数超过该值触发（0 = 关闭；默认 40） */
  summarizeAt: number;
  /** 压缩时保留最近多少条消息原文（默认 8） */
  summarizeWindow: number;
  /** 是否预载任务文本中出现的相关文件（默认 true） */
  preloadFiles: boolean;
  /** 是否启用技能（SKILL.md）发现与 skill 工具（默认 true） */
  skills: boolean;
  /**
   * 当前模型思考级别（reasoning_effort，OpenAI 系 low/medium/high；
   * 不配置则不带该参数——部分网关（DeepSeek 等）不认会回退不带）。
   * /variants 命令可切换；TUI 面板选项来自 reasoningEffortOptions。
   */
  reasoningEffort?: string;
  /**
   * /variants 支持的思考级别选项。**空数组 = 未配置 → 从模型数据源自动推导**
   * （models.dev 快照查表：effort 档位子集 / 仅开关 none·auto），查表也未命中时
   * 回退历史默认五档。用户显式写入了该字段则永远优先于查表。
   */
  reasoningEffortOptions: string[];
  /**
   * 内部合并表（运行时唯一形态）：providers 分组展开后合并进本表，供 /model 切换、
   * loop 请求、web 设置等消费。**不再从配置文件的扁平 models 字段解析**——
   * 端点/密钥只认 providers 分组（1.0）。
   *
   * 1.0 模型元数据（TODO 七 7.1）：limit（context/output token 上限）、modalities
   * （输入/输出类型数组）、capabilities（tools/reasoning/temperature）、apiModel 别名、
   * displayName、disabled 隐藏；variants = 命名请求叠加层表。未声明时的兜底假设见
   * client.ts MODEL_DEFAULTS。
   */
  models?: Record<string, ModelEntryConfig>;
  /**
   * Provider 分组（1.0 P0-3，对标 opencode providers）：**配置端点的唯一格式**——
   * 一个 baseURL 挂多个模型，同网关共享 baseURL/apiKey/userAgent/headers，
   * models 只写差异字段。加载期展开合并进 `models` 表供运行时消费。
   */
  providers?: Record<
    string,
    {
      baseURL?: string;
      apiKey?: string;
      userAgent?: string;
      headers?: Record<string, string>;
      /** 组级 token 单价（组内模型缺省继承，模型级按字段覆盖） */
      price?: ModelPrice;
      /** 组内模型：允许模型级 baseURL/apiKey 覆盖（继承/覆盖开关，D8）——缺省继承 provider */
      models?: Record<string, Omit<ModelEntryConfig, 'userAgent' | 'headers'>>;
      /**
       * 远端模型目录缓存（web 设置「获取模型列表」结果落盘）：只存展示用元数据
       * （id/context/effortOptions），不参与运行时展开——与 models（已启用模型）解耦；
       * 未拉取过 = undefined，前端据此显示「获取/刷新模型列表」。
       */
      modelCatalog?: Array<{ id: string; context?: number; effortOptions?: string[] }>;
    }
  >;
  /** 内部来源标记（不落盘）：provider 名 → 配置层（global/project/custom/profile）。
   *  未信任工作区据此拒绝项目层 provider 的 baseURL/密钥，防止环境 API Key 外泄。 */
  providerOrigins?: Record<string, string>;
  /** 内部标记：配置文件显式写了 reasoningEffortOptions（含空数组 = 明确关闭）。 */
  reasoningEffortOptionsExplicit?: boolean;
  /** 最多预载文件数（默认 5） */
  preloadMaxFiles: number;
  /** 单文件预载字节上限（默认 30KB） */
  preloadMaxBytes: number;
  /** 是否启用子代理（delegate 工具；默认 true） */
  allowSubagents: boolean;
  /** 子代理最大循环步数（默认 10） */
  maxSubagentSteps: number;
  /**
   * 子代理最大嵌套深度（第六节 P1：子代理可再委托，默认 5 层上限）。
   * 嵌套层级由 delegate 工具按深度注入新 delegate 控制。
   */
  maxSubagentDepth: number;
  /**
   * architect/editor 模型路由（第六节 P1，对标 Aider 双模型成本优化）：
   * · architect —— /plan 计划模式使用的强推理模型（缺省 = model）
   * · editor   —— 执行模式使用的轻量模型（缺省 = model）
   * 成本省 30-50%（强模型只规划、便宜模型执行）；同一端点下发模型名切换
   *（不同端点的 architect/editor 需配 models 表，MVP 不做跨端点路由）。
   */
  architect?: string;
  editor?: string;
  /**
   * TUI 底部状态行（输入区域下方的对话信息）显示哪些段、按什么顺序：
   * 段 id 数组，如 ['speed','cache','tokens','context']；空数组 = 不显示状态行。
   * /settings statusline 可视化配置（空格勾选、←/→ 排序、Enter 保存生效并持久化）。
   * 合法 id：speed（首token/速率）· cache（缓存命中）· tokens（输入/输出）· context（上下文）。
   */
  statusline: string[];
  /**
   * TUI 底部状态行**对齐方式**：left / center（默认）/ right。
   * /settings statusline 面板 `a` 键循环切换，Enter 保存生效并持久化。
   */
  statuslineAlign?: 'left' | 'center' | 'right';
  /**
   * 可配置快捷键（对标 OpenCode `keybinds`）：动作 id → 键串（逗号分隔多个绑定，
   * 支持 `<leader>` 前缀、`false` / `"none"` 解绑；特殊 id `leader` 设置前缀键）。
   * 缺省保留 Omni 原有 Ctrl+X 前缀快捷键与 Ctrl+P 命令面板。
   */
  keybinds?: Record<string, string | string[] | false>;
  /** Leader 行为（对标 OpenCode `leader.timeout` 毫秒，默认 2000） */
  leader?: { timeout?: number };
  /**
   * 终端标题开关（对标 OpenCode `terminal.title`；默认 true）。
   * false = TUI/mini 不写 OSC 标题（用户自行管理终端标题）。
   */
  terminal?: { title?: boolean };
  /**
   * TUI 专属配置（全屏模式）：
   * · statusLine：底部信息行（metaRow）有序段 id 列表，缺省走固定布局；
   *   合法项见 `src/tui/statusline.ts`（directory/io/cache/context/cost/model/effort/mode/rate）；
   *   空数组 = 隐藏底行；`/settings statusline` 面板可视化配置并持久化。
   */
  tui?: { statusLine?: string[] };
  /**
   * mini 模式配置（Codex 对等）：
   * · statusLine：底部状态行有序项（Codex `tui.status_line` 命名：model、model-with-reasoning、
   *   reasoning、current-dir、project-name、git-branch、context-window-size、context-used、
   *   context-remaining、used-tokens、total-input-tokens、total-output-tokens、status/run-state、
   *   permissions、version、plan-mode）；缺省保持既有默认布局；空数组隐藏状态行
   * · terminalTitle：Codex `terminal_title` 有序项（app-name、project-name、current-dir、activity、
   *   run-state、thread-title、model-with-reasoning、reasoning、context-remaining、context-used、
   *   git-branch 等），或 false 关闭标题管理
   */
  mini?: { statusLine?: string[]; terminalTitle?: string[] | boolean };
  /**
   * Attention 通知（OpenCode attention + Codex notification_method/condition 对等）：
   * · notifications：是否在 TUI 触发桌面通知（默认 false，opt-in）
   * · method：终端通知协议 auto（按 TERM_PROGRAM 选 osc9，其它 bel）/ osc9 / osc777 / bel
   * · condition：unfocused（默认，仅终端失焦时，需终端 focus 事件）/ always
   * · sound：是否播放提示音（默认 false，opt-in；OpenCode attention.sound 对等）
   * · volume：提示音音量 0..1（默认 0.5，OpenCode attention.volume 对等）
   * · sounds：按事件类型覆盖提示音文件（default/question/permission/error/done/subagent_done；
   *   缺省走终端 BEL；配置文件后 macOS 用 afplay / Linux paplay / Windows SoundPlayer 播放）
   */
  attention?: {
    notifications?: boolean;
    method?: 'auto' | 'osc9' | 'osc777' | 'bel';
    condition?: 'unfocused' | 'always';
    sound?: boolean;
    volume?: number;
    sounds?: Partial<Record<AttentionSoundName, string>>;
  };
  /** TUI 模型面板收藏（`provider/model` 键，OpenCode model-preference 对等） */
  favoriteModels?: string[];
  /** TUI 模型面板最近使用（最新在前，最多 10 个） */
  recentModels?: string[];
  /**
   * TUI 界面语言：'zh' 中文（默认） / 'en' 英文。
   * /settings 语言面板切换并持久化；界面 chrome（菜单/状态栏/footer/待发送/审批卡等）
   * 即时切换，命令面板的具体输出内容（/status 列表等）暂保持中文。
   */
  language: 'zh' | 'en';
  /**
   * 跨端主题（OpenCode theme.name/mode 对等）：name 为命名主题（内置 opencode/tokyonight/
   * gruvbox/catppuccin/nord/dracula 或 themes 目录自定义 JSON），mode 为 system/light/dark。
   * TUI `/settings theme` 面板搜索高亮即预览、Enter 持久化、Esc 还原；Web 通过 `/api/themes`
   * 共享同一目录与 /api/status.themeName 同步选择；webTheme 字段保留为 Web 模式覆盖兼容。
   */
  theme?: { name?: string; mode?: 'system' | 'light' | 'dark' };
  /**
   * Web/Electron 界面主题：'light' 亮色 / 'dark' 暗色 / 'system' 跟随系统（默认）。
   * 设置面板「主题」tab 切换并持久化到配置文件；前端按此设置 html 的 theme-light/theme-dark
   * 类（无类 = 跟随系统，由 CSS prefers-color-scheme 自动处理）。
   */
  webTheme: 'light' | 'dark' | 'system';
  /**
   * fallback 模型回退链（第七节 P0，对标 Claude Code fallbackModel）：主模型请求
   * 失败（429 限流 / 超时 / 5xx 网关错误——非 401 鉴权、非 abort）时**按序自动切换**
   * 备用端点重试本轮（最多 3 级），提示「已回退到 X」。条目为 models 表里的模型名
   * （缺省字段回退顶层 baseURL/apiKey）；空数组 = 不启用。
   */
  fallbackModels?: string[];
  /**
   * 自动 git commit（第五节 P2 git 集成深化，Aider 原子提交）：每轮对话结束后，
   * 若工作区有未提交改动则 `git add -A && git commit`（消息 = 该轮用户消息摘要）。
   * 仅在 git 仓库内生效；commit 失败静默（不打扰对话）。默认 false（显式开启）。
   */
  autoCommit?: boolean;
  /**
   * MCP 服务器（外部工具生态）：{ 名称: { command, args?, env? } } */
  mcpServers?: Record<string, McpServerConfig>;
  /**
   * 用户/项目级危险命令扩展正则列表（config `dangerousPatterns` 字段）。
   * 匹配的命令会在 safe 及以上档位触发审批；正则写在配置里，可用注释说明。
   * 示例：["(\s|^)docker\s+rm\s+-f\b", "(\s|^)az\s+logout\b"]
   */
  dangerousPatterns?: string[];
  /** OS 级沙箱档位：'off'（默认）| 'read-only' | 'workspace-write' | 'danger-full-access' */
  sandbox: SandboxMode;
  /**
   * workspace-write 沙箱的额外可写白名单（绝对路径；TODO 第九节 P2）。
   * 允许沙箱内命令写工作目录之外的指定路径（如 /tmp/omni-shared、家目录子集）；
   * 非绝对路径忽略。仅 workspace-write 档位生效（read-only 保持全禁写）。
   */
  sandboxWritePaths?: string[];
  /**
   * 沙箱网络白名单（1.0 P0-4 沙箱 2.0）：允许出站访问的 hostname 列表。
   * 配置后 attachRuntime 启动内置过滤代理（CONNECT 按 hostname 白名单放行，
   * 不解密 TLS），沙箱内命令经 http_proxy/https_proxy 环境变量走代理出网；
   * macOS Seatbelt 同时把「拒绝网络」收紧为「仅允许连代理端口」。
   * 空 = 维持全禁网（read-only / workspace-write 默认）。
   */
  sandboxNetworkAllow?: string[];
  /**
   * 沙箱不可用时 fail-closed（1.0 P0-4，企业安全门）：
   * · 缺省（未显式配置）且沙箱启用（read-only / workspace-write）→ **true**：
   *   平台无 sandbox-exec/bwrap/firejail，或网络白名单无法内核强制（Linux/firejail）
   *   时**拒绝执行命令**并提示原因——宁可不跑也不裸奔（secure by default）。
   * · 显式 `false` → 降级直接执行 + 提示（fail-open）；显式 `true` → 始终拒绝。
   * · `sandbox: off` / `danger-full-access` 不受影响（本字段无意义）。
   */
  sandboxFailClosed?: boolean;
  /**
   * 沙箱凭证 masking（1.0 P0-4）：传给沙箱内命令的环境变量里，命中名单或
   * 内置模式（*_KEY/*_TOKEN/*_SECRET/*_PASSWORD）的变量值替换为 sentinel 占位符
   * `__OMNI_MASKED__<原名>`——防 agent 执行的命令把凭据 echo 进上下文。
   */
  sandboxMaskEnv?: boolean;
  /** 是否注入代码库结构感知地图（repo map，P1；默认 true） */
  repoMap?: boolean;
  /** repo map 符号上限（默认 200） */
  repoMapMaxSymbols?: number;
  /** WebFetch 工具域名允许列表（空 = 全部） */
  webFetchDomains?: string[];
  /** WebSearch 工具 API key（Brave Search；缺省回退环境变量 BRAVE_API_KEY） */
  webSearchApiKey?: string;
  /**
   * 智能搜索开关（DeepSeek Web「智能搜索」对等；默认 true 保持既有行为）：
   * false 时主循环不向模型暴露 web_search 工具（工具定义与执行侧同时过滤）；
   * Web 输入区开关通过 /api/settings 切换并持久化到本字段。
   */
  webSearch?: boolean;
  /**
   * Web / Electron 上次使用的工作目录（`omni web` 与桌面应用启动时自动应用，
   * 界面「设置 → 工作目录」切换时持久化到这里）。优先级：OMNI_WEB_WORKSPACE
   * 环境变量 > 该字段 > 启动 cwd（cwd 为 "/" 时回退 home——Dock/Finder 启动场景）。
   */
  webWorkspace?: string;
  /**
   * 已知工作区列表（界面切换过的工作区都会记进来，去重、上限 20）。
   * 设置面板据此渲染可一键切换的工作区清单，无需每次重新浏览/输入。
   */
  webWorkspaces?: string[];
  /**
   * Hooks 生命周期自动化（对标 Claude Code）：{ 事件: [{ matcher?, command, timeoutMs? }] }。
   * 事件：UserPromptSubmit（改写 prompt）/ PreToolUse（硬拦截/改写参数）/ PostToolUse（输出回传上下文）/ Stop（要求继续修）/ Notification（通知）。
   * JSON 协议：事件上下文经 stdin 喂入，stdout 返回 JSON 决策（decision/updatedPrompt/updatedInput/hookSpecificOutput）。
   * matcher 按工具名过滤（`*`=全部，`read_*` 前缀通配）；超时/失败降级放行不阻塞主流程。
   */
  hooks?: HooksConfig;
  /**
   * 配置 profile 档案（第十二节 P2）：{ 档案名: { 部分配置字段 } }。
   * `--profile <名>` 把档案字段覆盖合并到层叠配置之上（工作/个人/离线多套一键切换）。
   * 仅 loadConfig 内部消费——最终返回的 OmniConfig 会删除该字段。
   * @internal
   */
  profiles?: Record<string, unknown>;
  /**
   * Web 多会话并发上限（1.0 P0-2）：同时运行的会话数上限（默认 3；每会话仍限 1 个
   * 并发运行）。超过时新发送返回 409 提示等待。0/负数回退默认。
   */
  webConcurrency?: number;
  /**
   * Web 账号密码认证（局域网直连 / Cloudflare 隧道 / 小程序共用）：
   * 单账号，口令只存 scrypt 哈希（`omni web auth set` 写入全局配置）。
   * 配置后非回环监听与 --tunnel 均要求登录；也可继续用 --token 兼容旧方式。
   */
  webAuth?: WebAuthConfig;
  /**
   * LSP 反馈闭环（1.0 P1-3）：write_file 成功后自动跑一次快速项目检查
   * （typecheck→lint，detectCheckCommand），诊断摘要以 `[诊断]` 追加进工具结果，
   * 模型即时自修复（opencode/Crush 的招牌差异点）。默认 false（显式开启——
   * 大仓库 typecheck 可能秒级耗时）。
   */
  diagnoseAfterEdit?: boolean;
  /**
   * 上下文压缩触发占比（1.0 P1-4）：模型 limit.context 已知时，估算 token 超过
   * context × 该占比即触发摘要压缩（消息数阈值 summarizeAt 仍然生效，两者取先到）。
   * 默认 0.7。
   */
  contextCompressRatio?: number;
  /**
   * 手动覆盖上下文窗口（/context <档位> 设置，单位 token；undefined/缺省 = 默认，
   * 跟随当前模型的 limit.context 自动识别）。覆盖后压缩触发预算与用量显示分母
   * 都按该值计算。档位：256/400/512/750/1000（K，即 256K…1000K tokens）。
   */
  contextLimit?: number;
  /**
   * OpenTelemetry 导出（1.0 P1-11）：**默认关闭、opt-in 显式**。开启后按 OTLP/HTTP
   * JSON 协议导出 session/token/cost/tool activity 指标与 span 到 endpoint；
   * prompt/工具内容默认脱敏（redact=true 只发元数据，不含任何用户文本）。
   */
  telemetry?: {
    enabled?: boolean;
    /** OTLP HTTP 基址（如 http://localhost:4318）——拼 /v1/metrics 与 /v1/traces */
    endpoint?: string;
    serviceName?: string;
    /** prompt 内容脱敏开关（默认 true = 只发长度/哈希等元数据） */
    redact?: boolean;
  };
  /**
   * 兼容性字段（P2 能力驱动请求构建）：自定义网关私有字段名——
   * compatibility.reasoningField = 该网关返回思考内容的字段名（DeepSeek 系
   * reasoning_content 已内置识别；其余字段名在此可配扩展，对标 opencode）。
   */
  compatibility?: { reasoningField?: string };
  /**
   * 密钥脱敏（2026-09 补课，对标 Codex secrets redaction）：会话 JSONL、write-diff
   * sidecar 与历史回放时把密钥形状文本替换为 [REDACTED]。默认开启。
   */
  redactSecrets?: boolean;
  /**
   * 插件清单（2026-09 PLG）：启用的插件名——每个插件位于
   * `~/.config/omni/plugins/<名>/plugin.json`，加载时把其 skills/agents/hooks/
   * mcpServers 合并进配置（只增不改）。空/缺省 = 不启用任何插件。
   */
  plugins?: string[];
  /** 自定义斜杠命令（OpenCode `commands` 对等；Markdown 文件命令与插件命令也会合并） */
  commands?: Record<string, CustomCommandConfig>;
  /** 旧版自定义命令字段（兼容 `command`；与 commands 合并，commands 优先） */
  command?: Record<string, CustomCommandConfig>;
  /**
   * AI 自动审批（2026-09 补课，对标 Codex --approve-for-me）：需要审批的操作先经
   * 一次轻量模型审阅（approve 放行 / deny 回传模型），审阅失败回退人工审批。
   * **不改变权限档位与沙箱边界**。默认关闭。
   */
  autoReview?: boolean;
  /**
   * TUI Vim 键位（2026-09 补课）：输入框 Vim 模式（Esc 进 normal / i 回 insert）。
   * 默认关闭，不影响非 Vim 用户。
   */
  vimMode?: boolean;
  /**
   * 子代理并发上限（2026-09 DYN）：同一时刻最多并行运行的 delegate 子代理数
   * （前台 + 后台统一计数；默认 4；超限排队等待而非失败）。
   */
  maxConcurrentSubagents?: number;
  /** 生效的配置来源（按优先级排列，用于 banner 展示与调试） */
  sources: string[];
}

/**
 * 模型 token 单价（单位 $/1M tokens；headless 成本估算用）。
 * 只收正有限数字，非法值加载期丢弃；缺省字段回退组级/环境变量/内置默认。
 */
export interface ModelPrice {
  /** 输入单价（$/1M prompt tokens） */
  input?: number;
  /** 输出单价（$/1M completion tokens） */
  output?: number;
  /** 缓存命中单价（$/1M cached tokens；缺省回退输入单价） */
  cacheRead?: number;
}

/**
 * 单个模型的配置条目（顶层 models 表 / providers.*.models 展开前的通用形态）。
 * 元数据字段见 ModelEndpoint 同名注释。
 */
export interface ModelEntryConfig {
  /** 所属 provider 名（providers 展开时由加载器写入） */
  provider?: string;
  baseURL?: string;
  apiKey?: string;
  userAgent?: string;
  headers?: Record<string, string>;
  /** token 单价（模型级覆盖组级；缺省回退环境变量/内置默认） */
  price?: ModelPrice;
  reasoningEffortOptions?: string[];
  reasoningEffort?: string;
  /** 当前选中的命名 variant（/variants <id> 切换后持久化到这里） */
  variant?: string;
  /** 命名 variants 叠加层表：{ id: { description?, reasoningEffort?, body?, headers? } } */
  variants?: Record<
    string,
    { description?: string; reasoningEffort?: string; body?: Record<string, unknown>; headers?: Record<string, string> }
  >;
  /** 发给 API 的真实模型名（目录友好名 ≠ API 名） */
  apiModel?: string;
  /** 传输协议：completions（默认）/ responses（muse-spark 等 Responses-only 模型走 /responses）/ anthropic（/anthropic/v1/messages，DeepSeek 扩展模式服务端工具） */
  protocol?: 'completions' | 'responses' | 'anthropic';
  displayName?: string;
  limit?: { context?: number; output?: number };
  modalities?: { input?: string[]; output?: string[] };
  capabilities?: { tools?: boolean; reasoning?: boolean; temperature?: boolean };
  disabled?: boolean;
}

/** 来自 CLI 的覆盖项 */
export interface ConfigOverrides {
  /** --config <path> */
  configPath?: string;
  /** --model <name> */
  model?: string;
  /** --profile <名>：套用配置档案（config profiles 字段；工作/个人/离线多套快照一键切换） */
  profile?: string;
  /** --sandbox <档位>：OS 级沙箱覆盖（codex -s 对等；注意 omni 的 -s 是 resume，此处只认 --sandbox） */
  sandbox?: string;
  /** --add-dir <目录>（可重复）：沙箱额外可写目录（codex --add-dir 对等；追加到 sandboxWritePaths） */
  addDirs?: string[];
  /** -i/--image <文件>（可重复）：初始图片附件（codex -i 对等；交互首轮/单次拼进 vision parts） */
  images?: string[];
  /** --approve-for-me：AI 自动审批（codex 同款；置 cfg.autoReview，不放宽权限/沙箱） */
  approveForMe?: boolean;
  /** -a/--ask-for-approval <策略>：审批策略覆盖（codex -a 对等；最高优先级） */
  askForApproval?: string;
  /** --strict-config：配置文件含未知顶层字段时报错（codex 同款；防拼写错误与已移除的旧字段） */
  strictConfig?: boolean;
  /** --ignore-user-config：跳过全局（用户级）配置文件（codex 同款；项目/显式 --config/profile/环境变量/CLI 照常生效） */
  ignoreUserConfig?: boolean;
}

/**
 * 配置 profile 档案（第十二节 P2，对标 Codex profiles）：
 * cfg.profiles = { 档案名: { 部分配置字段 } }；--profile <名> 把该档案的字段
 * **覆盖合并**到已加载的层叠结果之上（在项目/自定义配置之后、环境变量之前——
 * 环境变量仍可临时覆盖 profile）。档案里可放 model/baseURL/apiKey/maxSteps/
 * permission/sandbox/fallbackModels/models 等任意合法字段。
 * 未知名 → 报错提示可用名单（不静默——拼错名字继续跑比失败更危险）。
 */
function applyProfile(cfg: OmniConfig, profile: string, sources: string[]): void {
  const chosen = cfg.profiles?.[profile];
  if (!chosen || typeof chosen !== 'object' || Array.isArray(chosen)) {
    const names = Object.keys(cfg.profiles ?? {});
    throw new Error(
      `配置档案「${profile}」不存在。可用：${names.length > 0 ? names.join('、') : '（配置中无 profiles 定义）'}`
    );
  }
  // 档案子对象复用 apply 的字段解析（同一套类型校验）；sources 记为 profile 来源
  const tmpSources: string[] = [];
  apply(cfg, chosen as Record<string, unknown>, `profile:${profile}`, tmpSources, 'profile');
  addSource(sources, `profile:${profile}`);
}

// 轮次上限默认 50：典型任务（探索 ~3 + 修改 ~4 + 验证 ~2 + 修复迭代 ~4）在 15 次内
// 完成，20 对复杂任务偏紧；50 只作防死循环兜底，多数任务远用不满
const DEFAULTS = {
  model: 'gpt-4o-mini',
  maxSteps: 50,
  showThinking: true,
  showCost: true,
  permission: 'safe' as PermissionTier,
  auditLog: true,
  agentsFile: true,
  globalAgentsFile: true,
  autoMemory: true,
  summarizeAt: 40,
  summarizeWindow: 8,
  preloadFiles: true,
  skills: true,
  // 思考级别选项：空数组 = 未配置 → 端点展开时从模型数据源快照推导（查表未命中回退五档）
  // 见 src/config/model-context.ts resolveReasoningEffortOptions
  reasoningEffortOptions: [],
  preloadMaxFiles: 5,
  preloadMaxBytes: 30 * 1024,
  allowSubagents: true,
  maxSubagentSteps: 10,
  maxSubagentDepth: 5,
  statusline: ['speed', 'cache', 'tokens', 'context'],
  statuslineAlign: 'center' as 'left' | 'center' | 'right',
  language: 'zh' as 'zh' | 'en',
  theme: { name: 'opencode', mode: 'system' } as { name?: string; mode?: 'system' | 'light' | 'dark' },
  webTheme: 'system' as 'light' | 'dark' | 'system',
  sandbox: 'off' as SandboxMode,
  // 1.0 新增默认值：Web 并发上限 / 诊断闭环关 / 压缩占比 0.7
  webConcurrency: 3,
  diagnoseAfterEdit: false,
  contextCompressRatio: 0.7,
  // 2026-09 补课/PLG/DYN 默认值
  redactSecrets: true,
  maxConcurrentSubagents: 4,
  webSearch: true,
};

function readJson(file: string): Record<string, unknown> | null {
  let data: unknown;
  try {
    data = parseJsonc(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`配置文件解析失败（${file}）：${err instanceof Error ? err.message : err}`);
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) return data as Record<string, unknown>;
  throw new Error(`配置文件顶层必须是对象（${file}）`);
}

function addSource(sources: string[], s: string): void {
  if (!sources.includes(s)) sources.push(s);
}

/* ---------------- 1.0 模型元数据字段解析（纯函数，非法值丢弃） ---------------- */

/** variants 表解析：只收 id 合法 + 至少一个已知字段的条目 */
function parseVariantsField(
  v: unknown
): { variants?: Record<string, { description?: string; reasoningEffort?: string; body?: Record<string, unknown>; headers?: Record<string, string> }> } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, { description?: string; reasoningEffort?: string; body?: Record<string, unknown>; headers?: Record<string, string> }> = {};
  for (const [id, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const e = raw as Record<string, unknown>;
    const def: (typeof out)[string] = {
      ...(typeof e.description === 'string' ? { description: e.description } : {}),
      ...(typeof e.reasoningEffort === 'string' && e.reasoningEffort.trim()
        ? { reasoningEffort: e.reasoningEffort.trim() }
        : {}),
      ...(e.body && typeof e.body === 'object' && !Array.isArray(e.body)
        ? { body: e.body as Record<string, unknown> }
        : {}),
      ...(e.headers && typeof e.headers === 'object' && !Array.isArray(e.headers)
        ? { headers: e.headers as Record<string, string> }
        : {}),
    };
    if (Object.keys(def).length > 0) out[id] = def;
  }
  return Object.keys(out).length > 0 ? { variants: out } : {};
}

function parseLimitField(v: unknown): { limit?: { context?: number; output?: number } } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const e = v as Record<string, unknown>;
  const limit: { context?: number; output?: number } = {};
  if (typeof e.context === 'number' && Number.isFinite(e.context) && e.context > 0) limit.context = Math.floor(e.context);
  if (typeof e.output === 'number' && Number.isFinite(e.output) && e.output > 0) limit.output = Math.floor(e.output);
  return Object.keys(limit).length > 0 ? { limit } : {};
}

const MODALITY_KINDS = ['text', 'image', 'pdf', 'audio'];
function parseModalitiesField(v: unknown): { modalities?: { input?: string[]; output?: string[] } } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const e = v as Record<string, unknown>;
  const pick = (x: unknown): string[] | undefined =>
    Array.isArray(x)
      ? (x as unknown[]).filter((s): s is string => typeof s === 'string' && MODALITY_KINDS.includes(s))
      : undefined;
  const input = pick(e.input);
  const output = pick(e.output);
  return input || output ? { modalities: { ...(input ? { input } : {}), ...(output ? { output } : {}) } } : {};
}

function parseCapabilitiesField(v: unknown): { capabilities?: { tools?: boolean; reasoning?: boolean; temperature?: boolean } } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const e = v as Record<string, unknown>;
  const cap: { tools?: boolean; reasoning?: boolean; temperature?: boolean } = {};
  for (const k of ['tools', 'reasoning', 'temperature'] as const) {
    if (typeof e[k] === 'boolean') cap[k] = e[k] as boolean;
  }
  return Object.keys(cap).length > 0 ? { capabilities: cap } : {};
}

// 单价解析（per-model 计价）：只收正有限数字，非法（<=0/NaN/非数字）丢弃；
// 全非法 = 无 price 字段（调用方回退组级/环境变量/内置默认）
function parsePriceField(v: unknown): { price?: ModelPrice } {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const e = v as Record<string, unknown>;
  const price: ModelPrice = {};
  for (const k of ['input', 'output', 'cacheRead'] as const) {
    if (typeof e[k] === 'number' && Number.isFinite(e[k]) && (e[k] as number) > 0) price[k] = e[k] as number;
  }
  return Object.keys(price).length > 0 ? { price } : {};
}

/**
 * `{env:VAR}` 引用替换（1.0 P1）：密钥不进配置文件——配置里写
 * `"apiKey": "{env:GLM_KEY}"`，加载期替换为环境变量真实值；未设置时移除该字段
 * （回退顶层/环境变量的既有解析链），并提示一次。
 */
export function resolveEnvRef(value: string | undefined): string | undefined {
  if (!value) return value;
  const m = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value.trim());
  if (!m) return value;
  const name = m[1]!;
  const real = process.env[name];
  if (!real) {
    console.error(`⚠️ 配置引用的环境变量 ${name} 未设置——该字段按缺省处理（回退顶层/环境变量链）。`);
    return undefined;
  }
  return real;
}

function apply(cfg: OmniConfig, data: Record<string, unknown> | null, label: string, sources: string[], origin: string = 'other'): void {
  if (!data) return;
  if (typeof data.model === 'string') cfg.model = data.model;
  // 端点/密钥只认 providers 分组：不再解析顶层扁平 baseURL/apiKey/userAgent 与扁平
  // models 表（旧版兼容已移除）——环境变量 OMNI_BASE_URL/OMNI_API_KEY 仍可在 loadConfig
  // 阶段作为运行时覆盖写入 cfg.baseURL/cfg.apiKey。
  if (typeof data.maxSteps === 'number' && Number.isFinite(data.maxSteps)) {
    cfg.maxSteps = Math.max(1, Math.floor(data.maxSteps));
  }
  if (typeof data.showThinking === 'boolean') cfg.showThinking = data.showThinking;
  if (typeof data.showCost === 'boolean') cfg.showCost = data.showCost;
  if (['full', 'safe', 'ask', 'read'].includes(String(data.permission))) {
    cfg.permission = data.permission as PermissionTier;
  }
  if (typeof data.auditLog === 'boolean') cfg.auditLog = data.auditLog;
  if (typeof data.agentsFile === 'boolean') cfg.agentsFile = data.agentsFile;
  if (typeof data.globalAgentsFile === 'boolean') cfg.globalAgentsFile = data.globalAgentsFile;
  if (typeof data.autoMemory === 'boolean') cfg.autoMemory = data.autoMemory;
  if (typeof data.summarizeAt === 'number' && Number.isFinite(data.summarizeAt)) {
    cfg.summarizeAt = Math.max(0, Math.floor(data.summarizeAt));
  }
  if (typeof data.summarizeWindow === 'number' && Number.isFinite(data.summarizeWindow)) {
    cfg.summarizeWindow = Math.max(2, Math.floor(data.summarizeWindow));
  }
  if (typeof data.preloadFiles === 'boolean') cfg.preloadFiles = data.preloadFiles;
  if (typeof data.skills === 'boolean') cfg.skills = data.skills;
  if (typeof data.reasoningEffort === 'string' && data.reasoningEffort.trim()) {
    cfg.reasoningEffort = data.reasoningEffort.trim();
  }
  // Provider 分组（1.0 P0-3）：配置文件里唯一的端点格式，原样校验保留，
  // loadConfig 末尾统一展开合并进内部 models 表
  if (data.providers && typeof data.providers === 'object' && !Array.isArray(data.providers)) {
    const providers: NonNullable<OmniConfig['providers']> = {};
    for (const [name, v] of Object.entries(data.providers as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const p = v as Record<string, unknown>;
      const entry: NonNullable<OmniConfig['providers']>[string] = {
        ...(typeof p.baseURL === 'string' ? { baseURL: p.baseURL } : {}),
        ...(typeof p.apiKey === 'string' ? { apiKey: p.apiKey } : {}),
        ...(typeof p.userAgent === 'string' ? { userAgent: p.userAgent } : {}),
        ...(p.headers && typeof p.headers === 'object' && !Array.isArray(p.headers)
          ? { headers: p.headers as Record<string, string> }
          : {}),
        ...parsePriceField(p.price),
        ...(p.modelCatalog && Array.isArray(p.modelCatalog)
          ? {
              modelCatalog: (p.modelCatalog as unknown[])
                .map((c) => {
                  const cc = (c ?? {}) as Record<string, unknown>;
                  const id = typeof cc.id === 'string' ? cc.id.trim() : '';
                  if (!id) return null;
                  const out: { id: string; context?: number; effortOptions?: string[] } = { id };
                  if (typeof cc.context === 'number' && cc.context > 0) out.context = Math.floor(cc.context);
                  if (Array.isArray(cc.effortOptions)) {
                    const eo = (cc.effortOptions as unknown[]).filter((x): x is string => typeof x === 'string' && !!x.trim());
                    if (eo.length) out.effortOptions = eo;
                  }
                  return out;
                })
                .filter((x): x is { id: string; context?: number; effortOptions?: string[] } => x !== null),
            }
          : {}),
      };
      if (p.models && typeof p.models === 'object' && !Array.isArray(p.models)) {
        const pmodels: NonNullable<NonNullable<OmniConfig['providers']>[string]['models']> = {};
        for (const [mid, mv] of Object.entries(p.models as Record<string, unknown>)) {
          if (!mv || typeof mv !== 'object') continue;
          const e = mv as Record<string, unknown>;
          if (Object.keys(e).length === 0) {
            pmodels[mid] = {};
            continue;
          }
          pmodels[mid] = {
            provider: name,
            ...(typeof e.baseURL === 'string' && e.baseURL.trim() ? { baseURL: e.baseURL.trim() } : {}),
            ...(typeof e.apiKey === 'string' && e.apiKey.trim() ? { apiKey: e.apiKey.trim() } : {}),
            ...(Array.isArray(e.reasoningEffortOptions)
              ? {
                  reasoningEffortOptions: (e.reasoningEffortOptions as unknown[]).filter(
                    (x): x is string => typeof x === 'string' && !!x.trim()
                  ),
                }
              : {}),
            ...(typeof e.reasoningEffort === 'string' && e.reasoningEffort.trim()
              ? { reasoningEffort: e.reasoningEffort.trim() }
              : {}),
            ...(typeof e.variant === 'string' && e.variant.trim() ? { variant: e.variant.trim() } : {}),
            ...parseVariantsField(e.variants),
            ...(typeof e.apiModel === 'string' && e.apiModel.trim() ? { apiModel: e.apiModel.trim() } : {}),
            ...(e.protocol === 'responses' || e.protocol === 'completions' || e.protocol === 'anthropic' ? { protocol: e.protocol } : {}),
            ...(typeof e.displayName === 'string' && e.displayName.trim()
              ? { displayName: e.displayName.trim() }
              : {}),
            ...parseLimitField(e.limit),
            ...parseModalitiesField(e.modalities),
            ...parseCapabilitiesField(e.capabilities),
            ...parsePriceField(e.price),
            ...(e.disabled === true ? { disabled: true } : {}),
          };
        }
        entry.models = pmodels;
      }
      providers[name] = entry;
    }
    if (Object.keys(providers).length > 0) {
      cfg.providers = providers;
      cfg.providerOrigins = Object.fromEntries(Object.keys(providers).map((name) => [name, origin]));
    }
  }
  if (Array.isArray(data.reasoningEffortOptions)) {
    const arr = (data.reasoningEffortOptions as unknown[]).filter((x): x is string => typeof x === 'string' && !!x.trim());
    // 显式空数组 = 明确关闭思考级别切换，必须能覆盖低层非空配置。
    cfg.reasoningEffortOptions = arr;
    cfg.reasoningEffortOptionsExplicit = true;
  }
  if (typeof data.preloadMaxFiles === 'number' && Number.isFinite(data.preloadMaxFiles)) {
    cfg.preloadMaxFiles = Math.max(0, Math.floor(data.preloadMaxFiles));
  }
  if (typeof data.preloadMaxBytes === 'number' && Number.isFinite(data.preloadMaxBytes)) {
    cfg.preloadMaxBytes = Math.max(1024, Math.floor(data.preloadMaxBytes));
  }
  if (typeof data.allowSubagents === 'boolean') cfg.allowSubagents = data.allowSubagents;
  if (typeof data.maxSubagentSteps === 'number' && Number.isFinite(data.maxSubagentSteps)) {
    cfg.maxSubagentSteps = Math.max(1, Math.floor(data.maxSubagentSteps));
  }
  if (typeof data.maxSubagentDepth === 'number' && Number.isFinite(data.maxSubagentDepth)) {
    cfg.maxSubagentDepth = Math.max(1, Math.min(10, Math.floor(data.maxSubagentDepth)));
  }
  if (typeof data.architect === 'string' && data.architect.trim()) cfg.architect = data.architect.trim();
  if (typeof data.editor === 'string' && data.editor.trim()) cfg.editor = data.editor.trim();
  if (typeof data.repoMap === 'boolean') cfg.repoMap = data.repoMap;
  if (typeof data.repoMapMaxSymbols === 'number' && Number.isFinite(data.repoMapMaxSymbols)) {
    cfg.repoMapMaxSymbols = Math.max(10, Math.min(2000, Math.floor(data.repoMapMaxSymbols)));
  }
  if (Array.isArray(data.webFetchDomains)) {
    const arr = (data.webFetchDomains as unknown[]).filter((x): x is string => typeof x === 'string' && !!x.trim());
    if (arr.length > 0) cfg.webFetchDomains = arr;
  }
  if (typeof data.webSearchApiKey === 'string' && data.webSearchApiKey.trim()) {
    cfg.webSearchApiKey = data.webSearchApiKey.trim();
  }
  if (typeof data.webSearch === 'boolean') cfg.webSearch = data.webSearch;
  // 危险命令扩展正则：只收合法字符串（非法正则会在 dangerousCommand 里兜底忽略）
  if (Array.isArray(data.dangerousPatterns)) {
    const arr = (data.dangerousPatterns as unknown[]).filter(
      (x): x is string => typeof x === 'string' && !!x.trim()
    );
    if (arr.length > 0) cfg.dangerousPatterns = arr;
  }
  // fallback 回退链：最多 3 级、去重、不与主模型同名（与主模型相同无意义）
  if (Array.isArray(data.fallbackModels)) {
    const arr = [...new Set((data.fallbackModels as unknown[]).filter(
      (x): x is string => typeof x === 'string' && !!x.trim()
    ).map((x) => x.trim()))].slice(0, 3);
    if (arr.length > 0 && !(arr.length === 1 && arr[0] === data.model)) cfg.fallbackModels = arr;
  }
  if (typeof data.autoCommit === 'boolean') cfg.autoCommit = data.autoCommit;
  // OS 级沙箱档位：非法值回退 off
  const sb = String(data.sandbox ?? '');
  if (['off', 'read-only', 'workspace-write', 'danger-full-access'].includes(sb)) {
    cfg.sandbox = sb as SandboxMode;
  }
  // workspace-write 白名单：只收绝对路径字符串
  if (Array.isArray(data.sandboxWritePaths)) {
    const arr = [...new Set((data.sandboxWritePaths as unknown[]).filter(
      (x): x is string => typeof x === 'string' && x.startsWith('/')
    ))];
    if (arr.length > 0) cfg.sandboxWritePaths = arr;
  }
  // 沙箱 2.0（1.0 P0-4）：网络白名单 / fail-closed / 凭证 masking
  if (Array.isArray(data.sandboxNetworkAllow)) {
    const arr = [...new Set((data.sandboxNetworkAllow as unknown[]).filter(
      (x): x is string => typeof x === 'string' && !!x.trim()
    ).map((x) => x.trim().toLowerCase()))];
    if (arr.length > 0) cfg.sandboxNetworkAllow = arr;
  }
  if (typeof data.sandboxFailClosed === 'boolean') cfg.sandboxFailClosed = data.sandboxFailClosed;
  if (typeof data.sandboxMaskEnv === 'boolean') cfg.sandboxMaskEnv = data.sandboxMaskEnv;
  // Web 并发上限（1.0 P0-2）
  if (typeof data.webConcurrency === 'number' && Number.isFinite(data.webConcurrency)) {
    cfg.webConcurrency = Math.max(1, Math.min(16, Math.floor(data.webConcurrency)));
  }
  // Web 账号密码认证：只接受结构完整的对象（用户名 + scrypt 哈希），其余字段可选校验
  if (data.webAuth && typeof data.webAuth === 'object' && !Array.isArray(data.webAuth)) {
    const a = data.webAuth as Record<string, unknown>;
    const username = typeof a.username === 'string' ? a.username.trim() : '';
    const passwordHash = typeof a.passwordHash === 'string' ? a.passwordHash.trim() : '';
    if (username && /^scrypt\$\d+\$\d+\$\d+\$[\w-]+\$[\w-]+$/.test(passwordHash)) {
      cfg.webAuth = {
        username,
        passwordHash,
        ...(typeof a.secret === 'string' && a.secret.trim() ? { secret: a.secret.trim() } : {}),
        ...(typeof a.sessionDays === 'number' && Number.isFinite(a.sessionDays)
          ? { sessionDays: Math.max(1, Math.min(365, Math.floor(a.sessionDays))) }
          : {}),
      };
    } else {
      // 结构不完整：明确警告（静默忽略会让用户以为已启用认证）
      console.warn('⚠️ webAuth 配置不完整，已忽略——请运行 `omni web auth set` 重新生成');
    }
  }
  // 诊断闭环开关（1.0 P1-3）与压缩占比（1.0 P1-4）
  if (typeof data.diagnoseAfterEdit === 'boolean') cfg.diagnoseAfterEdit = data.diagnoseAfterEdit;
  if (typeof data.contextCompressRatio === 'number' && Number.isFinite(data.contextCompressRatio)) {
    cfg.contextCompressRatio = Math.min(0.95, Math.max(0.3, data.contextCompressRatio));
  }
  // 手动覆盖上下文窗口（/context <档位>，单位 token；0/缺省/非法 = 默认跟随模型）
  if (typeof data.contextLimit === 'number' && Number.isFinite(data.contextLimit) && data.contextLimit > 0) {
    cfg.contextLimit = Math.floor(data.contextLimit);
  }
  // 2026-09 补课/PLG/DYN：密钥脱敏 / 自动审批 / Vim 键位 / 子代理并发 / 插件清单
  if (typeof data.redactSecrets === 'boolean') cfg.redactSecrets = data.redactSecrets;
  if (typeof data.autoReview === 'boolean') cfg.autoReview = data.autoReview;
  if (typeof data.vimMode === 'boolean') cfg.vimMode = data.vimMode;
  if (typeof data.maxConcurrentSubagents === 'number' && Number.isFinite(data.maxConcurrentSubagents)) {
    cfg.maxConcurrentSubagents = Math.max(1, Math.min(16, Math.floor(data.maxConcurrentSubagents)));
  }
  if (Array.isArray(data.plugins)) {
    cfg.plugins = [
      ...new Set(
        (data.plugins as unknown[])
          .filter((x): x is string => typeof x === 'string' && !!x.trim())
          .map((x) => x.trim())
      ),
    ];
  }
  const parseCommandMap = (raw: unknown): Record<string, CustomCommandConfig> | undefined => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const out: Record<string, CustomCommandConfig> = {};
    for (const [rawName, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
      const name = rawName.replace(/^\//, '').trim();
      if (!name || !rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
      const entry = rawEntry as Record<string, unknown>;
      if (typeof entry.template !== 'string' || !entry.template.trim()) continue;
      const model = typeof entry.model === 'string'
        ? entry.model
        : (entry.model && typeof entry.model === 'object' && !Array.isArray(entry.model)
            ? entry.model as CustomCommandConfig['model']
            : undefined);
      out[name] = {
        template: entry.template,
        ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
        ...(typeof entry.agent === 'string' && entry.agent ? { agent: entry.agent } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(typeof entry.variant === 'string' && entry.variant ? { variant: entry.variant } : {}),
        ...(entry.subtask === true ? { subtask: true } : {}),
        ...(entry.subagent === true ? { subagent: true } : {}),
      };
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const parsedCommands = parseCommandMap(data.commands);
  const parsedLegacyCommand = parseCommandMap(data.command);
  if (parsedCommands) cfg.commands = parsedCommands;
  if (parsedLegacyCommand) cfg.command = parsedLegacyCommand;
  if (data.telemetry && typeof data.telemetry === 'object' && !Array.isArray(data.telemetry)) {
    const t = data.telemetry as Record<string, unknown>;
    cfg.telemetry = {
      ...(typeof t.enabled === 'boolean' ? { enabled: t.enabled } : {}),
      ...(typeof t.endpoint === 'string' && t.endpoint.trim() ? { endpoint: t.endpoint.trim() } : {}),
      ...(typeof t.serviceName === 'string' && t.serviceName.trim() ? { serviceName: t.serviceName.trim() } : {}),
      ...(typeof t.redact === 'boolean' ? { redact: t.redact } : {}),
    };
  }
  // 状态行段配置：只保留合法 id（非法/未知 id 丢弃，避免渲染层找不到段）；
  // 空数组 = 不显示状态行（用户全部取消勾选）；未配置保持默认全段
  if (Array.isArray(data.statusline)) {
    const arr = (data.statusline as unknown[])
      .filter((x): x is string => typeof x === 'string')
      .filter((x) => ['speed', 'cache', 'tokens', 'context'].includes(x));
    cfg.statusline = arr;
  }
  // 状态行对齐方式：只认 left/center/right，其余回退默认居中
  if (data.statuslineAlign === 'left' || data.statuslineAlign === 'right' || data.statuslineAlign === 'center') {
    cfg.statuslineAlign = data.statuslineAlign;
  }
  // 可配置 keymap（OpenCode keybinds）：只接受字符串/字符串数组/false，非法值丢弃
  if (data.keybinds && typeof data.keybinds === 'object' && !Array.isArray(data.keybinds)) {
    const merged: Record<string, string | string[] | false> = { ...(cfg.keybinds ?? {}) };
    for (const [action, value] of Object.entries(data.keybinds as Record<string, unknown>)) {
      if (!action) continue;
      if (value === false || value === 'none') {
        merged[action] = false;
      } else if (typeof value === 'string') {
        if (value.trim()) merged[action] = value.trim();
      } else if (Array.isArray(value)) {
        const arr = value.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim());
        merged[action] = arr.length > 0 ? arr : false;
      }
    }
    cfg.keybinds = merged;
  }
  if (data.leader && typeof data.leader === 'object' && !Array.isArray(data.leader)) {
    const timeout = Number((data.leader as Record<string, unknown>).timeout);
    if (Number.isFinite(timeout) && timeout > 0) cfg.leader = { timeout: Math.floor(timeout) };
  }
  if (data.terminal && typeof data.terminal === 'object' && !Array.isArray(data.terminal)) {
    const title = (data.terminal as Record<string, unknown>).title;
    if (typeof title === 'boolean') cfg.terminal = { ...(cfg.terminal ?? {}), title };
  }
  if (data.tui && typeof data.tui === 'object' && !Array.isArray(data.tui)) {
    const statusLine = (data.tui as Record<string, unknown>).statusLine;
    if (Array.isArray(statusLine)) {
      cfg.tui = {
        ...(cfg.tui ?? {}),
        statusLine: statusLine.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()),
      };
    }
  }
  if (data.attention && typeof data.attention === 'object' && !Array.isArray(data.attention)) {
    const a = data.attention as Record<string, unknown>;
    const attention: NonNullable<OmniConfig['attention']> = { ...(cfg.attention ?? {}) };
    if (typeof a.notifications === 'boolean') attention.notifications = a.notifications;
    if (a.method === 'auto' || a.method === 'osc9' || a.method === 'osc777' || a.method === 'bel') attention.method = a.method;
    if (a.condition === 'unfocused' || a.condition === 'always') attention.condition = a.condition;
    if (typeof a.sound === 'boolean') attention.sound = a.sound;
    if (typeof a.volume === 'number' && Number.isFinite(a.volume)) attention.volume = Math.min(1, Math.max(0, a.volume));
    if (a.sounds && typeof a.sounds === 'object' && !Array.isArray(a.sounds)) {
      const sounds: Partial<Record<AttentionSoundName, string>> = { ...(attention.sounds ?? {}) };
      for (const name of ATTENTION_SOUND_NAMES) {
        const value = (a.sounds as Record<string, unknown>)[name];
        if (typeof value === 'string' && value.trim()) sounds[name] = value.trim();
      }
      if (Object.keys(sounds).length > 0) attention.sounds = sounds;
    }
    if (Object.keys(attention).length > 0) cfg.attention = attention;
  }
  if (data.mini && typeof data.mini === 'object' && !Array.isArray(data.mini)) {
    const mini = data.mini as Record<string, unknown>;
    const next = { ...(cfg.mini ?? {}) };
    if (Array.isArray(mini.statusLine)) {
      next.statusLine = mini.statusLine
        .filter((x): x is string => typeof x === 'string' && !!x.trim())
        .map((x) => x.trim());
    }
    if (mini.terminalTitle === false) next.terminalTitle = false;
    else if (Array.isArray(mini.terminalTitle)) {
      next.terminalTitle = mini.terminalTitle
        .filter((x): x is string => typeof x === 'string' && !!x.trim())
        .map((x) => x.trim());
    }
    cfg.mini = next;
  }
  for (const field of ['favoriteModels', 'recentModels'] as const) {
    const raw = data[field];
    if (!Array.isArray(raw)) continue;
    const list = [...new Set(raw.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()))].slice(0, field === 'recentModels' ? 10 : 50);
    cfg[field] = list;
  }
  // 界面语言：只认 zh/en，其余回退默认中文
  if (data.language === 'zh' || data.language === 'en') cfg.language = data.language;
  // 跨端主题：兼容字符串简写（theme: "tokyonight"）与对象 { name, mode }
  if (typeof data.theme === 'string' && data.theme.trim()) {
    cfg.theme = { ...(cfg.theme ?? {}), name: data.theme.trim().slice(0, 80) };
  } else if (data.theme && typeof data.theme === 'object' && !Array.isArray(data.theme)) {
    const th = data.theme as Record<string, unknown>;
    const next = { ...(cfg.theme ?? {}) };
    if (typeof th.name === 'string' && th.name.trim()) next.name = th.name.trim().slice(0, 80);
    if (th.mode === 'system' || th.mode === 'light' || th.mode === 'dark') next.mode = th.mode;
    cfg.theme = next;
  }
  // Web 主题：只认 light/dark/system
  if (data.webTheme === 'light' || data.webTheme === 'dark' || data.webTheme === 'system') {
    cfg.webTheme = data.webTheme;
  }
  // Web/Electron 上次工作目录（界面切换时持久化；启动时自动应用）
  if (typeof data.webWorkspace === 'string' && data.webWorkspace.trim()) {
    cfg.webWorkspace = data.webWorkspace.trim();
  }
  // 已知工作区列表：只收非空字符串、去重、上限 20
  if (Array.isArray(data.webWorkspaces)) {
    const arr: string[] = [];
    for (const x of data.webWorkspaces as unknown[]) {
      if (typeof x === 'string' && x.trim() && !arr.includes(x.trim())) arr.push(x.trim());
    }
    if (arr.length > 0) cfg.webWorkspaces = arr.slice(0, 20);
  }
  if (data.hooks && typeof data.hooks === 'object' && !Array.isArray(data.hooks)) {
    // **分层叠加合并**（全局 → 项目 → 自定义）：同一事件各层的 hook 全部保留并按层顺序运行
    //（低层在前）——项目 hook 与全局 hook 共存，无需在单层重复声明。
    for (const [eventName, defs] of Object.entries(data.hooks as Record<string, unknown>)) {
      if (!HOOK_EVENTS.includes(eventName as (typeof HOOK_EVENTS)[number])) continue; // 未知事件丢弃
      if (!Array.isArray(defs)) continue;
      const list: HookDefinition[] = [];
      for (const d of defs) {
        if (!d || typeof d !== 'object') continue;
        const v = d as Record<string, unknown>;
        // 1.0 P1-1：command 与 http 两种 handler——command 或 url 至少一个
        const hasCommand = typeof v.command === 'string' && !!v.command.trim();
        const hasUrl = typeof v.url === 'string' && /^https?:\/\//.test(v.url.trim());
        if (!hasCommand && !hasUrl) continue;
        list.push({
          ...(hasCommand ? { command: (v.command as string).trim() } : {}),
          ...(hasUrl ? { url: (v.url as string).trim() } : {}),
          matcher: typeof v.matcher === 'string' && v.matcher.trim() ? v.matcher.trim() : undefined,
          timeoutMs:
            typeof v.timeoutMs === 'number' && Number.isFinite(v.timeoutMs)
              ? Math.max(1000, Math.floor(v.timeoutMs))
              : undefined,
        });
      }
      if (list.length === 0) continue;
      // 追加到既有列表（低层已写入的保留在前），实现跨层叠加
      cfg.hooks = {
        ...cfg.hooks,
        [eventName]: [...(cfg.hooks?.[eventName as keyof HooksConfig] ?? []), ...list],
      };
    }
  }
  if (data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)) {
    const servers: Record<string, McpServerConfig> = {};
    for (const [name, v] of Object.entries(data.mcpServers as Record<string, unknown>)) {
      if (v && typeof v === 'object') {
        const raw = v as Record<string, unknown>;
        if (typeof raw.command !== 'string' && typeof raw.url !== 'string') continue; // 至少一种传输
        const mode = raw.defaultToolsApprovalMode;
        const cfg: McpServerConfig = {
          command: typeof raw.command === 'string' ? raw.command : undefined,
          args: Array.isArray(raw.args) ? (raw.args as string[]) : undefined,
          env: raw.env && typeof raw.env === 'object' ? (raw.env as Record<string, string>) : undefined,
          url: typeof raw.url === 'string' ? raw.url : undefined,
          headers: raw.headers && typeof raw.headers === 'object'
            ? (raw.headers as Record<string, string>)
            : undefined,
          // clientId 曾被 allowlist 漏掉：add 落盘后重载即丢，OAuth 登录永远走回退
          clientId: typeof raw.clientId === 'string' ? raw.clientId : undefined,
          clientSecret: typeof raw.clientSecret === 'string' ? raw.clientSecret : undefined,
          oauthResource: typeof raw.oauthResource === 'string' ? raw.oauthResource : undefined,
          oauthClientRegistration:
            raw.oauthClientRegistration === 'cimd' || raw.oauthClientRegistration === 'dcr' || raw.oauthClientRegistration === 'auto'
              ? raw.oauthClientRegistration
              : undefined,
          enabledTools: Array.isArray(raw.enabledTools)
            ? (raw.enabledTools as string[]).filter((s) => typeof s === 'string')
            : undefined,
          disabledTools: Array.isArray(raw.disabledTools)
            ? (raw.disabledTools as string[]).filter((s) => typeof s === 'string')
            : undefined,
          defaultToolsApprovalMode:
            mode === 'auto' || mode === 'prompt' || mode === 'writes' || mode === 'approve'
              ? mode
              : undefined,
        };
        servers[name] = cfg;
      }
    }
    if (Object.keys(servers).length > 0) cfg.mcpServers = servers;
  }
  // 兼容性字段：reasoningField 只收非空字符串
  if (data.compatibility && typeof data.compatibility === 'object' && !Array.isArray(data.compatibility)) {
    const c = data.compatibility as Record<string, unknown>;
    if (typeof c.reasoningField === 'string' && c.reasoningField.trim()) {
      cfg.compatibility = { reasoningField: c.reasoningField.trim() };
    }
  }
  // 配置 profile 档案定义：原样保留在 cfg 上（--profile 消费；不参与字段级校验——
  // 档案内容千差万别，只在被选中时经 applyProfile 二次解析）
  if (data.profiles && typeof data.profiles === 'object' && !Array.isArray(data.profiles)) {
    cfg.profiles = { ...(cfg.profiles ?? {}), ...(data.profiles as Record<string, unknown>) };
    // 不留在最终配置上暴露给运行时（仅 loadConfig 内部消费）——导出前由 loadConfig 删除
  }
  addSource(sources, label);
}

/** 加载并合并全部配置层，返回最终配置 */
/** 配置文件合法顶层字段（--strict-config 校验用；$schema 是编辑器提示，恒放行）。
 * 注意：顶层 baseURL/apiKey/userAgent/models 不在此列——文件层已不再解析它们
 * （只认 providers 分组/环境变量），strict 下点名正是为了抓住这类静默失效。 */
const KNOWN_CONFIG_KEYS: ReadonlySet<string> = new Set([
  '$schema',
  'agentsFile', 'allowSubagents', 'attention', 'architect', 'auditLog', 'autoCommit', 'autoMemory',
  'autoReview', 'command', 'commands', 'compatibility', 'contextCompressRatio', 'contextLimit', 'dangerousPatterns',
  'diagnoseAfterEdit', 'editor', 'fallbackModels', 'favoriteModels', 'globalAgentsFile', 'hooks', 'keybinds', 'language', 'leader',
  'maxConcurrentSubagents', 'maxSteps', 'maxSubagentDepth', 'maxSubagentSteps', 'mcpServers', 'mini',
  'model', 'permission', 'plugins', 'preloadFiles', 'preloadMaxBytes', 'preloadMaxFiles',
  'profiles', 'providers', 'recentModels', 'reasoningEffort', 'reasoningEffortOptions', 'redactSecrets',
  'repoMap', 'repoMapMaxSymbols', 'sandbox', 'sandboxFailClosed', 'sandboxMaskEnv',
  'sandboxNetworkAllow', 'sandboxWritePaths', 'showCost', 'showThinking', 'skills', 'statusline',
  'statuslineAlign', 'summarizeAt', 'summarizeWindow', 'telemetry', 'terminal', 'theme', 'tui', 'vimMode',
  'webAuth', 'webConcurrency', 'webFetchDomains', 'webSearch', 'webSearchApiKey', 'webTheme', 'webWorkspace',
  'webWorkspaces',
]);

/** --strict-config：未知顶层字段直接报错（文件路径 + 字段名 + 处置建议） */
function checkStrictKeys(data: Record<string, unknown> | null, file: string): void {
  if (!data) return;
  const unknown = Object.keys(data).filter((k) => !KNOWN_CONFIG_KEYS.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `配置文件 ${file} 含未知字段：${unknown.join('、')}（--strict-config 校验；删除/改名后重试，合法字段见 omni.example.jsonc）`
    );
  }
}

export function loadConfig(overrides: ConfigOverrides = {}, cwd?: string): OmniConfig {
  const cfg: OmniConfig = { ...DEFAULTS, sources: [] };
  const sources = cfg.sources;

  // 1) 全局配置：$XDG_CONFIG_HOME/omni/ 或 ~/.config/omni/
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const strict = overrides.strictConfig === true;
  const globalFile = findInDir(path.join(configHome, 'omni'));
  // --ignore-user-config：只跳用户层（codex 同款；显式 --config 照常加载见下）
  if (globalFile && overrides.ignoreUserConfig !== true) {
    const data = readJson(globalFile);
    if (strict) checkStrictKeys(data, globalFile);
    apply(cfg, data, globalFile, sources, 'global');
  }

  // 2) 项目配置：cwd 向上找
  const projectFile = findProjectConfig(cwd ?? process.cwd());
  if (projectFile) {
    const data = readJson(projectFile);
    if (strict) checkStrictKeys(data, projectFile);
    apply(cfg, data, projectFile, sources, 'project');
  }

  // 3) 自定义配置：--config 优先于 OMNI_CONFIG
  const customFile = overrides.configPath || process.env.OMNI_CONFIG;
  if (customFile) {
    const p = path.resolve(customFile);
    if (existsSync(p)) {
      const data = readJson(p);
      if (strict) checkStrictKeys(data, p);
      apply(cfg, data, p, sources, 'custom');
    } else if (overrides.configPath) {
      throw new Error(`配置文件不存在：${p}（--config 显式指定）`);
    } else {
      console.error(`⚠️ 自定义配置文件不存在：${p}`);
    }
  }

  // 3.5) 配置 profile（--profile / OMNI_PROFILE）：档案字段覆盖层叠结果
  //（环境变量在其后仍可临时覆盖——profile 是持久预设，env 是临时指定）
  const profileName = overrides.profile || process.env.OMNI_PROFILE;
  if (profileName) applyProfile(cfg, profileName, sources);
  // profiles 定义只在加载期消费，不暴露给运行时（/status 等不需要看到）
  delete cfg.profiles;

  // 4) 环境变量
  if (process.env.OMNI_API_KEY) {
    cfg.apiKey = process.env.OMNI_API_KEY;
    addSource(sources, '环境变量 OMNI_API_KEY');
  }
  if (process.env.OMNI_BASE_URL) {
    cfg.baseURL = process.env.OMNI_BASE_URL;
    addSource(sources, '环境变量 OMNI_BASE_URL');
  }
  if (process.env.OMNI_MODEL) {
    cfg.model = process.env.OMNI_MODEL;
    addSource(sources, '环境变量 OMNI_MODEL');
  }
  if (process.env.OMNI_MAX_STEPS) {
    const n = Number(process.env.OMNI_MAX_STEPS);
    if (Number.isFinite(n) && n >= 1) cfg.maxSteps = Math.floor(n);
    addSource(sources, '环境变量 OMNI_MAX_STEPS');
  }
  if (process.env.OMNI_SHOW_THINKING) {
    cfg.showThinking = !['0', 'false', 'no', 'off'].includes(process.env.OMNI_SHOW_THINKING.toLowerCase());
    addSource(sources, '环境变量 OMNI_SHOW_THINKING');
  }
  if (process.env.OMNI_PERMISSION) {
    const p = process.env.OMNI_PERMISSION.toLowerCase();
    if (['full', 'safe', 'ask', 'read'].includes(p)) {
      cfg.permission = p as PermissionTier;
      addSource(sources, '环境变量 OMNI_PERMISSION');
    }
  }

  // 5) CLI 参数
  if (overrides.model) {
    cfg.model = overrides.model;
    addSource(sources, 'CLI --model');
  }
  if (typeof overrides.sandbox === 'string') {
    // --sandbox 覆盖（codex -s 对等）：非法值忽略（回退配置文件值，与 data.sandbox 同规则）
    const sb = overrides.sandbox.trim();
    if (['off', 'read-only', 'workspace-write', 'danger-full-access'].includes(sb)) {
      cfg.sandbox = sb as SandboxMode;
      addSource(sources, 'CLI --sandbox');
    }
  }
  if (overrides.approveForMe) {
    // --approve-for-me：AI 自动审批总开关（codex 同款；审阅器在 attachRuntime 装配，失败回退人工）
    cfg.autoReview = true;
    addSource(sources, 'CLI --approve-for-me');
  }
  if (overrides.askForApproval !== undefined) {
    // -a/--ask-for-approval（codex -a 对等）：codex 值映射进原生四档
    //（never=从不询问≈full 直通；on-request=模型决定≈safe 危险询问）+ 原生档位直通；
    // 非法值直接抛错（fail-closed：权限档位猜错方向就是安全事故，不静默回退）
    const v = overrides.askForApproval.trim().toLowerCase();
    const mapped =
      v === 'never' ? 'full'
      : v === 'on-request' || v === 'onrequest' ? 'safe'
      : v === 'full' || v === 'safe' || v === 'ask' || v === 'read' ? v
      : null;
    if (!mapped) {
      throw new Error(`-a/--ask-for-approval 非法（never | on-request | full | safe | ask | read）：${overrides.askForApproval}`);
    }
    cfg.permission = mapped as PermissionTier;
    addSource(sources, 'CLI -a/--ask-for-approval');
  }
  if (overrides.addDirs?.length) {
    // --add-dir 追加（codex --add-dir 对等）：相对路径按当前目录展开；去重（下游 normalize 只要绝对路径）
    const extra = overrides.addDirs.map((d) => d.trim()).filter(Boolean).map((d) => path.resolve(d));
    const merged = [...(cfg.sandboxWritePaths ?? [])];
    for (const d of extra) if (!merged.includes(d)) merged.push(d);
    if (merged.length > (cfg.sandboxWritePaths ?? []).length) {
      cfg.sandboxWritePaths = merged;
      addSource(sources, 'CLI --add-dir');
    }
  }

  // 兼容：未设置 OMNI_API_KEY 时读 OPENAI_API_KEY
  if (!cfg.apiKey && process.env.OPENAI_API_KEY) {
    cfg.apiKey = process.env.OPENAI_API_KEY;
    addSource(sources, '环境变量 OPENAI_API_KEY');
  }

  /* ---------------- 1.0 模型层收尾：{env:VAR} 替换 + providers 展开合并 ---------------- */
  const envResolvedKey = resolveEnvRef(cfg.apiKey);
  if (envResolvedKey === undefined && cfg.apiKey) cfg.apiKey = undefined;
  else if (envResolvedKey) cfg.apiKey = envResolvedKey;
  if (cfg.providers) {
    for (const p of Object.values(cfg.providers)) {
      if (p.apiKey) {
        const r = resolveEnvRef(p.apiKey);
        if (r === undefined) delete p.apiKey;
        else p.apiKey = r;
      }
    }
    // Provider 展开（1.0 P0-3）：provider 级 → model 级逐字段覆盖，合并进内部 models 表
    // （唯一来源——配置文件不再解析扁平 models 字段）。key 冲突不存在（无扁平表），
    // 模型名含 / 时仍改挂 `provider/modelID` 避免歧义（/model 面板按该名切换）。
    const models: Record<string, ModelEntryConfig> = {};
    for (const [pname, p] of Object.entries(cfg.providers)) {
      for (const [mid, m] of Object.entries(p.models ?? {})) {
        // 组级 price 与模型级 price 按字段合并（模型级优先，如组定 input、模型只覆盖 output）
        const { price: modelPrice, apiKey: modelKeyRaw, ...mrest } = m;
        const merged: ModelEntryConfig = {
          ...(p.baseURL ? { baseURL: p.baseURL } : {}),
          ...(p.apiKey ? { apiKey: p.apiKey } : {}),
          ...(p.userAgent ? { userAgent: p.userAgent } : {}),
          ...(p.headers ? { headers: p.headers } : {}),
          ...mrest,
        };
        // 模型级 apiKey 也支持 {env:VAR} 整值引用；缺失时回退 provider 级（不发送字面量）。
        if (modelKeyRaw) {
          const resolved = resolveEnvRef(modelKeyRaw);
          if (resolved !== undefined) merged.apiKey = resolved;
          else delete merged.apiKey;
        }
        if (p.price ?? modelPrice) merged.price = { ...p.price, ...modelPrice };
        const key = mid.includes('/') ? `${pname}/${mid}` : mid;
        merged.apiModel ??= mid; // 目录友好名 ≠ API 名：缺省 apiModel = 原始 modelID
        merged.provider = pname;
        models[key] = merged;
      }
    }
    if (Object.keys(models).length > 0) cfg.models = models;
  }

  // MCP headers 的 `{env:VAR}` 引用替换（密钥不进配置文件；
  // `mcp add --bearer-token-env-var` 即写 `Authorization: Bearer {env:VAR}` 落盘形态）。
  // 与 apiKey 整值引用不同：header 值里引用是子串，需逐个替换；任一缺失则删键（fail-closed）。
  // （resolveEnvRef 只处理整值，此处不用它）
  if (cfg.mcpServers) {
    for (const srv of Object.values(cfg.mcpServers)) {
      if (!srv.headers) continue;
      for (const [k, v] of Object.entries(srv.headers)) {
        if (typeof v !== 'string' || !v.includes('{env:')) continue;
        let missing = false;
        const replaced = v.replace(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name) => {
          const real = process.env[name as string];
          if (!real) {
            missing = true;
            return m;
          }
          return real;
        });
        if (missing) {
          console.error(`⚠️ MCP headers 引用环境变量未设置——已移除 ${k}（回退请设置对应环境变量）。`);
          delete srv.headers[k];
        } else {
          srv.headers[k] = replaced;
        }
      }
    }
  }

  // 密钥脱敏开关（2026-09 补课）：默认开；显式 false 关闭
  setSecretRedaction(cfg.redactSecrets !== false);

  // 沙箱 fail-closed 默认（§4.1 secure by default）：沙箱启用（read-only / workspace-write）
  // 且用户未显式配置时，默认 fail-closed——平台无沙箱原语（或网络白名单无法内核强制）时
  // 拒绝执行，而不是静默裸奔。显式 sandboxFailClosed:false 可退回 fail-open 降级放行；
  // sandbox: off / danger-full-access 不受影响（保持 false）。
  if (cfg.sandboxFailClosed === undefined) {
    cfg.sandboxFailClosed = cfg.sandbox === 'read-only' || cfg.sandbox === 'workspace-write';
  }

  return cfg;
}
