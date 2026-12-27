/**
 * TUI 状态：Agent 运行过程的可变状态（纯对象，无响应式依赖）。
 *
 * 由 TuiOutput 写入，render 层在每次 paint 时读取并重建渲染树。
 * 模型：一列"段落"（TuiLine），paint 时按 \n 拆成多行。
 */
import type { PermissionTier } from '../safety/policy.js';
import type { TokenUsage } from '../output/types.js';
import type { WriteDiff } from '../output/format.js';
import type { OmniMarkAxis } from './omni-mark.js';
import { t, type TuiLang } from './i18n.js';
import type { AskQuestion, AskResult } from '../tools/ask.js';
import type { ApprovalResponse } from '../safety/index.js';
import type { PaletteEntry, TuiPalette } from './palette.js';
import type { CopyTarget } from '../agent/copy-targets.js';
import { resolveKeymap, type ResolvedKeymap } from './keymap.js';

/** spinner 动画帧（braille 点阵） */
export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * 终端主题设置（/theme 命令可切换）：
 *   · system = 跟随系统（默认，按终端背景亮度自动检测）
 *   · light / dark = 手动强制
 */
export type TuiThemeMode = 'system' | 'light' | 'dark';

export type TuiLineKind =
  | 'thinking' // 💭 思考（浅色）
  | 'answer' // 最终回答（默认色）
  | 'user' // 用户消息（白字灰底 + 蓝色细线，无 ❯ 前缀）
  | 'meta' // 元信息（浅色）
  | 'warn' // 警告（黄色）
  | 'task' // 任务标题（青色加粗）
  | 'tool' // 工具调用卡片（可点击展开/收起）
  | 'tokens'; // 当次 token 使用统计（收起=汇总，点击展开=逐次 LLM 请求明细）

/**
 * 当次对话轮（一次用户消息 → 回答结束）的 token 使用统计（kind === 'tokens' 时由
 * TuiLine.tokens 携带）：usages = 该轮内**每次 LLM 请求**的用量（onUsage 按请求顺序
 * 收集，一轮可能有多次——多步工具调用每步各一次），汇总 = 各请求之和；
 * expanded = 是否展开逐项明细（默认收起只显示汇总，用户要求）。
 */
export interface TurnTokens {
  usages: TokenUsage[];
  expanded: boolean;
  model?: string;
  durMs?: number;
  genMs?: number;
  /** 本轮首 token 均值（毫秒；多步请求取均值；无数据/旧历史为 null → 不显示该段） */
  firstTokenAvg?: number | null;
  /** 本轮是否 Plan 模式（创建时快照——头行显示 Plan/Build + 对应模式色，历史轮不随当前模式漂移） */
  plan?: boolean;
}

/** 工具卡片状态：执行中 / 成功 / 失败 */
export type ToolStatus = 'running' | 'ok' | 'err';

/**
 * 工具调用卡片数据（kind === 'tool' 时由 TuiLine.card 携带）。
 * 渲染成圆角方框：标题 + 摘要 + 状态；完成后默认收起，点击展开输出。
 */
export interface ToolCard {
  id: number;
  /**
   * 主循环工具配对序号（loop 的 toolSeq，onToolStep 第 6 参；与 delegate 子代理
   * 事件的 ev.seq / runOpts.subagentStops 注册 key 同一命名空间）。card.id 是
   * TUI 本地自增（点击命中/展开唯一）；seq 用于子代理事件/停止与并行工具结果的精确配对——
   * 二者不同源（loop 每轮从 0 起、TUI 全局递增），不可混用。
   */
  seq?: number;
  /** 并行 read_file 合并成单张卡片时记录关联的全部 toolSeq，确保后续结果精确配对不误伤其它运行中卡片 */
  seqs?: number[];
  name: string;
  /** 人类可读摘要（如 `$ echo mock-ok` / `→ Read 路径`） */
  summary: string;
  status: ToolStatus;
  /** 输出预览行（previewOutput 前 5 行） */
  output: string[];
  /** 是否展开显示输出 */
  expanded: boolean;
  /** 工具返回的字符数（收起态执行缩略行显示） */
  chars?: number;
  /** read_file：并行多读合并的路径列表（>1 时标题 `→ Read N files`，展开逐条 ⤷） */
  paths?: string[];
  /** write_file 写入前后对比（新增=original null / 修改=左右对比；无对比数据为 null） */
  diff?: WriteDiff | null;
  /** edit_file 局部替换 diff（仅替换区域；newLines=空=删除） */
  edit?: import('../output/format.js').EditDiff | null;
  /** run_command 实时输出流（行级 append；onCommandOutput 调用时填入；结果到达时清空） */
  liveLines?: string[];
  /** delegate 子代理结果摘要（onSubagentEvent end 填充）：收起态显示命令行 + `✓ N 步 · 结果首行` */
  subagent?: { name: string; ok: boolean; steps: number; summary?: string; stopped?: boolean; durationMs?: number };
  /** delegate 原命令行快照（onSubagentEvent start 保存，end 还原——运行中 summary 被进度覆盖） */
  _cmd?: string;
  /**
   * delegate 子代理执行明细（1.0 可视化：点击展开查看思考与工具全过程）。
   * subagentRun = 运行中动态状态（状态文案/当前步/是否停止请求中）；items =
   * 按序追加的事件明细（think 思考增量 / tool 工具调用 / result 输出预览）。
   * 存储截断：明细行数上限（subagentDetailMax）——超长任务只保留最近片段，防爆 UI。
   */
  subagentDetail?: {
    /** 当前进度文案（如 `思考中 2/10` / `⠋ search_code 3/10`；停止后 = 已停止） */
    status: string;
    /** 是否已被用户停止（stopped 事件置 true；渲染「已停止」态） */
    stopped: boolean;
    /** 明细条目（按到达顺序；最多 subagentDetailMax 条） */
    items: {
      kind: 'think' | 'tool' | 'result';
      text: string;
      /** tool 条目工具名 / result 条目 ok 标记（渲染颜色用） */
      name?: string;
      ok?: boolean;
    }[];
    /** 明细总行数（含被截断丢弃的——渲染「… 更早 N 条已省略」用） */
    dropped: number;
  };
}

export interface TuiLine {
  kind: TuiLineKind;
  text: string;
  /** kind === 'tool' 时携带卡片数据 */
  card?: ToolCard;
  /** kind === 'thinking' 时携带思考耗时（毫秒；思考中由 TuiOutput 逐 chunk 刷新实时值，
   *  思考区结束时写入最终值，展开态头行显示 `· 3.2s`） */
  thinkingMs?: number;
  /** kind === 'thinking' 且正在流式思考（思考区未结束）：头行前缀显示 loading spinner
   *  （`⠋ thinking · 实时耗时`）；思考完（finish）置 false → 头行变 `- thinking · 耗时` */
  thinkingRunning?: boolean;
  /** kind === 'tokens' 时携带当次 token 统计（usages + 展开态） */
  tokens?: TurnTokens;
}

/**
 * 运行中的 delegate 子代理（输入框上方 command 样式面板一行，见 state.delegateRuns）。
 * 生命周期：onToolStep(delegate) 创建 → onSubagentEvent 更新 status/明细 →
 * onToolResult（delegate 完成）移除面板行 + 对话流留结果卡。
 */
export interface DelegateRun {
  /** 工具配对序号（loop toolSeq；事件/停止路由 key；同时是结果卡 ToolCard.seq） */
  seq: number;
  /** 标题：委托摘要（formatToolCall 结果，如 `→ 子代理 · 检查目录`） */
  title: string;
  /** 子代理名（delegate/agent 名；start 事件到达后可用） */
  name: string;
  /** 进度文案（`运行中` / `思考中 2/10` / `⠋ search_code 3/10` / 停止态） */
  status: string;
  /** 是否已被用户停止（stopped 事件置 true） */
  stopped: boolean;
  /** 停止请求已发出（点击停止后置位，防重复；stopped/end 事件清除面板行） */
  stopRequested: boolean;
  /** 是否已收尾（end 事件：完成或失败——面板行等待 onToolResult 移除，不再接收新事件） */
  ended: boolean;
  /** 是否失败结束（end 事件 status!=='ok' 置位；渲染结果卡 ✗ 态） */
  failed: boolean;
  /** 是否展开明细（点击标题行切换；就地展开/收起） */
  expanded: boolean;
  /** 实际步数（end 事件 steps；收尾结果卡 `✓ N 步` 用——缺省回退工具明细条数） */
  steps: number;
  /** 实际耗时 ms（end 事件 durationMs；结果卡展开头行用） */
  durationMs: number;
  /** 委托任务（start 事件携带；展开明细时可选展示） */
  task?: string;
  /** 明细条目（截断上限 DelegateRun.ITEM_MAX；超限丢最早计 dropped） */
  items: { kind: 'think' | 'tool' | 'result'; text: string; ok?: boolean }[];
  /** 被截断丢弃的明细条数（渲染「更早 N 条已省略」） */
  dropped: number;
}

/** DelegateRun 明细条数上限（超出丢最早——防超长子代理把面板/内存撑爆） */
export const DELEGATE_ITEM_MAX = 120;

/** 右上角 toast 提示类型：info 信息 / success 成功 / error 错误 */
export type TuiToastType = 'info' | 'success' | 'error';

/**
 * 右上角 toast（Alert notification）：短暂显示后自动消失，不占对话流、不阻塞输入。
 * 覆盖：拖选复制成功（✓ 已复制）、模型/思考级别切换、命令面板短结果、错误提示。
 */
export interface TuiToast {
  text: string;
  type: TuiToastType;
  /** 通知分类（permission/question/done/error/subagent/info）——决定 toast 图标 */
  category?: TuiNotificationCategory;
  /** 过期时间戳（Date.now()）：repaintTree 每帧检查，过期即清除；pushToast 另有定时器兜底 */
  expiresAt: number;
}

/** 通知分类（OpenCode attention / session-tabs unread 对等） */
export type TuiNotificationCategory = 'permission' | 'question' | 'done' | 'error' | 'subagent' | 'info';

export interface TuiNotification {
  id: number;
  category: TuiNotificationCategory;
  text: string;
  createdAt: number;
  read: boolean;
  refId?: string;
}
export const TUI_NOTIFICATION_MAX = 100;

export const NOTIFICATION_CATEGORIES: TuiNotificationCategory[] = ['permission', 'question', 'done', 'error', 'subagent', 'info'];

/** 通知分类图标（toast / /notifications 面板共用） */
export function notificationCategoryIcon(category: TuiNotificationCategory): string {
  switch (category) {
    case 'permission': return '⚠';
    case 'question': return '?';
    case 'done': return '✓';
    case 'error': return '✕';
    case 'subagent': return '↳';
    default: return '•';
  }
}

/** toast 显示时长（毫秒） */
export const TOAST_MS = 2600;

/**
 * 弹出右上角 toast：设置 state.toast + 过期时间；过期后经 state.schedulePaint（
 * TuiOutput 构造时注入）触发一次重绘清除。调用方自身的 paint（如拖选 up 分支、
 * 命令执行后）会立即渲染它。
 */
export function pushToast(state: TuiState, text: string, type: TuiToastType = 'info', opts: { category?: TuiNotificationCategory } = {}): void {
  state.toast = { text, type, ...(opts.category ? { category: opts.category } : {}), expiresAt: Date.now() + TOAST_MS };
  const timer = setTimeout(() => {
    if (state.toast && state.toast.expiresAt <= Date.now()) {
      state.toast = null;
      state.schedulePaint?.();
    }
  }, TOAST_MS + 60);
  timer.unref?.();
}


/** 记录一条通知（不自动弹 toast）；超出上限丢最旧。 */
export function pushNotification(
  state: TuiState,
  category: TuiNotificationCategory,
  text: string,
  opts: { refId?: string; read?: boolean; plain?: boolean } = {}
): TuiNotification {
  const note: TuiNotification = {
    id: ++state.notificationSeq,
    category,
    text: opts.plain ? text : `${notificationCategoryIcon(category)} ${text}`,
    createdAt: Date.now(),
    read: opts.read === true,
    ...(opts.refId ? { refId: opts.refId } : {}),
  };
  state.notifications.push(note);
  if (state.notifications.length > TUI_NOTIFICATION_MAX) {
    state.notifications.splice(0, state.notifications.length - TUI_NOTIFICATION_MAX);
  }
  state.schedulePaint?.();
  return note;
}

/** 记录通知 + 弹出分类 toast（事件型通知统一入口） */
export function pushNotificationEvent(
  state: TuiState,
  category: TuiNotificationCategory,
  text: string,
  opts: { type?: TuiToastType; toast?: boolean; refId?: string; read?: boolean } = {}
): TuiNotification {
  const note = pushNotification(state, category, text, { refId: opts.refId, read: opts.read });
  if (opts.toast !== false) {
    const type = opts.type ?? (category === 'error' ? 'error' : category === 'done' ? 'success' : 'info');
    pushToast(state, text, type, { category });
  }
  return note;
}

export function markNotificationRead(state: TuiState, id: number | undefined): boolean {
  if (id === undefined) return false;
  const note = state.notifications.find((n) => n.id === id);
  if (!note || note.read) return false;
  note.read = true;
  state.schedulePaint?.();
  return true;
}

export function markNotificationsReadByRef(state: TuiState, refId: string): number {
  let changed = 0;
  for (const note of state.notifications) {
    if (note.refId === refId && !note.read) { note.read = true; changed++; }
  }
  if (changed > 0) state.schedulePaint?.();
  return changed;
}

export function markAllNotificationsRead(state: TuiState): number {
  let changed = 0;
  for (const note of state.notifications) {
    if (!note.read) { note.read = true; changed++; }
  }
  if (changed > 0) state.schedulePaint?.();
  return changed;
}

export function unreadNotificationCount(state: TuiState): number {
  return state.notifications.reduce((n, item) => n + (item.read ? 0 : 1), 0);
}

export function clearNotifications(state: TuiState): void {
  state.notifications.length = 0;
  state.schedulePaint?.();
}

/** 通知单行（/notifications 面板）：未读 ● / 已读 ○ + [分类] + 文本 + 时间 */
export function formatNotificationLine(note: TuiNotification, lang: TuiLang = 'zh'): string {
  const marker = note.read ? '○' : '●';
  const label = t(lang, `notify.category.${note.category}`);
  const d = new Date(note.createdAt);
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${marker} [${label}] ${note.text}  ${time}`;
}

/** 待发送消息类型：queue = 正常排队（Enter）；steer = 打断优先（Cmd/Ctrl/Option+Enter，插入最前） */
export type PendingMode = 'queue' | 'steer';

/** 待发送消息（输入框上方小视图展示；进入对话前可选中/移动/删除/编辑） */
export interface PendingMessage {
  id: number;
  mode: PendingMode;
  text: string;
  /** 随该条消息发送的图片路径（剪贴板 Ctrl+V / 初始 -i；排队时不丢） */
  images?: string[];
  /** 持久 inbox 条目 id（服务端 `/api/sessions/:id/inbox` 或本地侧车 JSONL；durable queue 同步键） */
  inboxId?: string;
}

/** 内容区滚动意图（一次性，由 computeRows 在下次重绘时消费） */
export type ScrollAction = 'line-up' | 'line-down' | 'page-up' | 'page-down' | 'top' | 'bottom';

/** 滚动意图；lines 为逐行滚动步长（鼠标滚轮一格约 3 行） */
export interface ScrollIntent {
  action: ScrollAction;
  lines?: number;
}

/** 命令面板（/theme 等）：圆角方框 + 可选项，↑/↓ 或数字选择、Enter 确认、Esc 取消 */
export interface TuiMenu {
  /** 面板 id（选择后按 id 分发处理） */
  id: string;
  /** 面板标题（如「主题」） */
  title: string;
  /** 选项（group=true 为分组头行：dim 展示、不可选中、不参与 ↑/↓/数字选择） */
  options: { label: string; value: string; group?: boolean; right?: string }[];
  /** 当前高亮的选项下标（› 光标） */
  selectedIndex: number;
  /** 当前生效的值（✓ 标记） */
  currentValue: string;
  /**
   * 窗口滚动：可见窗口首项下标（选项超面板高度时滚动查看，同联想浮层 suggest.top 模式）。
   * 由渲染层（menuPanelRows）每帧收敛——选中项必须保持在窗口内（交互层 ↑/↓ 移动
   * selectedIndex，渲染兜底把窗口跟随到选中项）。
   */
  scrollTop: number;
  /** 渲染层计算的当前可见窗口行数（供数字快捷键 1..9 限制在可见窗口内） */
  window?: number;
  /** 共享 Server 菜单：确认/取消只返回选择，运行时切换由服务端执行。 */
  resolve?: (value: string | null) => void;
  /** 可搜索菜单（模型面板）当前查询串（输入字符/退格即时重算 options） */
  query?: string;
  /** 可搜索菜单按查询重建 options（openModelMenu 注入；保持 state 解耦） */
  rebuildOptions?: (query: string, state: TuiState) => TuiMenu['options'];
  /** 模型面板 provider 过滤（Tab/Shift+Tab 循环：'' = 全部） */
  providerFilter?: string;
}

/**
 * 工具调用审批（安全护栏）：`run_command` 命中危险命令 / 权限分级要求确认时，
 * 内容流末尾渲染审批卡片（`[y] 批准  [n] 拒绝`），鼠标点击左右半区或键盘 y/n 决定。
 */
export interface TuiApproval {
  /** 请求审批的工具名 */
  tool: string;
  /** 人类可读摘要（如 `$ rm -rf /`） */
  summary: string;
  /** 需要审批的原因（危险命令匹配 / 权限策略） */
  reason: string;
  /** 拒绝并说明模式（按 d 进入；卡片内独立输入缓冲，Enter 提交反馈） */
  feedbackMode?: boolean;
  /** 拒绝说明输入缓冲（feedbackMode 时渲染） */
  feedback?: string;
}

/**
 * 向用户提问面板（ask_user 工具）：输入区上方**竖向勾选列表**（`[x]` 勾选、支持
 * 单选/多选、末尾自定义行键入内容），底部确认行（Enter/点击确认提交）。与审批
 * 卡片同队列模式（串行展示）。
 */
export interface TuiAsk {
  /** 问题（模型 ask_user 的 question；多问题时为当前题） */
  question: string;
  /** 候选选项（工具通常 2-6 个，远程会话选择可能更多；按窗口每行一个显示） */
  options: string[];
  /** true = 多选（可勾选多个选项）；false = 单选（勾选自动互斥） */
  multiple: boolean;
  /** 勾选的选项下标集合（单选最多 1 个；Set 便于切换） */
  selected: Set<number>;
  /** 自定义输入缓冲（面板**独立输入**——打字/Backspace/空格由 ask 按键处理器直接写这里，
   *  不经过主输入框——用户要求 ask 自带独立输入框；有内容即视为勾选） */
  custom: string;
  /** 高亮行光标（0..options.length；options.length = 自定义行） */
  cursor: number;
  /** 长候选列表的可见窗口首项，由渲染随高亮项收敛。 */
  top?: number;
  /** 多问题工作流：完整问题列表（缺省 = 单题兼容旧状态构造） */
  questions?: AskQuestion[];
  /** 当前题下标（0-based；缺省 0） */
  index?: number;
  /** 已收集答案（按题下标；最后一题提交时合并） */
  answers?: string[][];
  /** 当前题 header（极短标签） */
  header?: string;
  /** 当前题选项描述（与 options 对齐） */
  optionDescriptions?: (string | undefined)[];
  /** 是否批量模式（questions 数组输入：允许空答案推进；旧单题保持未选择不提交） */
  batch?: boolean;
}

/**
 * 会话运行统计（模型行中间段与 turn-footer 的数据源）：
 *   · turns —— 轮数（onTurnStart，交互每轮用户提交 / 单次任务各 1 次）
 *   · steps —— 工具调用总次数（onToolStep）
 *   · llmMs —— LLM 流式请求累计墙钟（onLlmLap）
 *   · toolsMs —— 工具执行累计墙钟（onToolsLap）
 *   · firstTokenSum / firstTokenCount —— 首 token 延迟累计（平均 = sum/count）
 *   · cached —— 缓存命中 token 累计（onUsage；命中率 = cached / prompt）
 */
export interface SessionStats {
  /** 仅累计 token 与生成计时配对、采样充分的请求。 */
  rateTokens?: number;
  rateMs?: number;
  turns: number;
  steps: number;
  llmMs: number;
  toolsMs: number;
  firstTokenSum: number;
  firstTokenCount: number;
  /** 纯生成耗时累计（lastContentAt - firstTokenAt，排除首 token 等待；速率单独使用配对样本） */
  genMs: number;
  cached: number;
}

export interface TuiFindState {
  query: string;
  index: number;
  /** 下次渲染要滚动到的逻辑行（消费后清空） */
  scrollLine?: number | null;
}

export interface TuiKbSelectState {
  anchor: number;
  focus: number;
  scrollLine?: number | null;
}

/**
 * 命令输出面板：**所有 / 命令的输出（含 /skill、/session、/status 等）统一进这个
 * 独立浮层窗口，不进对话流（state.lines）**——用户要求「所有的 command 都是独立
 * 窗口，不要影响对话流」。圆角方框 + 标题，内容超高时 ↑/↓ 滚动，Esc/Enter 关闭。
 */
export interface CmdPanel {
  /** 面板标题（如 /skill、/session 20260813） */
  title: string;
  /** 输出行（纯文本；渲染层按面板宽折行 + 垂直滚动） */
  lines: string[];
  /** 滚动位置（渲染层 clamp 到合法区间） */
  scroll: number;
}

/**
 * 斜杠命令联想列表（输入框内容以 / 开头时显示在输入框上方）。
 *
 * 非模态：用户可继续输入（列表按最新文本过滤，无匹配自动隐藏）；
 * ↑/↓ 移动高亮、Tab 填入命令、Enter 直接执行高亮命令、Esc 关闭。
 * 由 repaintTree 在 paint 时按输入框最新文本刷新（互不影响输入）。
 */
export interface CmdSuggestion {
  /** / 后面的已输入部分（用于过滤） */
  query: string;
  /** 全部匹配的命令名（name 与 aliases；**不再截断**——↑/↓ 可滚动到全部，渲染层只显示窗口） */
  items: string[];
  /** 可见窗口首项下标（滚动位置；选中项始终在窗口内） */
  top: number;
  /** 当前高亮下标（0..items.length-1） */
  selected: number;
  /** 可见窗口行数（repaint 按高度预算计算；interactive 滚动用） */
  window: number;
}

/**
 * @ 提及文件选择列表（输入框内容含 @ 时显示在输入框上方，与 / 命令联想共用浮层）。
 *
 * 非模态：可继续输入（列表按光标前最后一个 @ 后的文本过滤，无匹配自动隐藏）；
 * ↑/↓ 移动高亮、Tab/Enter 选中插入、Esc 关闭；目录以 / 结尾（选中后保留 / 继续
 * 进入下一层浏览），文件插入后加空格结束提及。
 * 查询为**模糊匹配 + 跨目录递归检索**：非空查询从 cwd 递归整个项目（文件名前缀 >
 * 文件名包含 > 路径包含 > fzf 模糊子序列）；空查询（或 @dir/）只列该目录顶层。
 */
export interface MentionSuggestion {
  /** @ 后的查询（可含 / 限定目录，如 src/ma → 只在 src/ 下检索）；空 = 顶层浏览 */
  query: string;
  /** @ 在输入文本中的起始下标（插入时替换 @query 整段） */
  atIndex: number;
  /** 全部匹配的文件/目录路径（目录以 / 结尾；含目录前缀；**不截断**——↑/↓ 可滚动） */
  items: string[];
  /** 可见窗口首项下标（滚动位置；选中项始终在窗口内） */
  top: number;
  /** 当前高亮下标 */
  selected: number;
  /** 可见窗口行数（repaint 按高度预算计算；interactive 滚动用） */
  window: number;
}

export interface TuiState {
  lines: TuiLine[];
  status: string;
  model: string;
  /** 当前模型所属 provider 组名（config providers 分组；模型不在分组内为空串）。
   *  interactive 从 runOpts.models 按 state.model 解析；/model 切换时 applyEndpoint 同步。 */
  provider: string;
  version: string;
  /** 内容区滚动位置：null = 跟随最新（自动）；数字 = 视口首行索引（上滚状态） */
  scrollTop: number | null;
  /** 待消费的滚动意图（按键/滚轮 → computeRows 消费，避免滚动数学散落在事件层） */
  scrollIntent: ScrollIntent | null;
  /**
   * 输入框当前内容行数（1-5，多行编辑自动增高）。repaintTree 每次从
   * 输入框的 lineCount 实时同步；computeRows 用它精确计算内容区预算——
   * 输入框变高时内容区相应减少，状态栏/输入框永远不会被挤出去。
   */
  /**
   * Ctrl+X 前缀快捷键是否激活（opencode 风格）：激活时下一个按键触发
   * 绑定动作（t 主题 / p 权限 / m 模型 / v 级别 / s 设置 / l 计划 / h 思考 /
   * u 撤销 / r 重做 / c 清空 / ? 帮助），Esc 或未绑定键取消前缀。
   * 激活期间状态栏显示绑定键提示（shortcut.hint）。
   */
  shortcutPrefix: boolean;
  /**
   * 运行时 keymap（OpenCode keybinds 对等）：配置 keybinds/leader 解析后的绑定表；
   * 缺省保留 Ctrl+X 前缀快捷键与 Ctrl+P 命令面板。interactive 启动时按 cfg 重建。
   */
  keymap: ResolvedKeymap;
  /** `/keymap` 捕获态：等待用户按键的 actionId（null = 未捕获）；按键被捕获并写回配置 */
  keymapCapture: string | null;
  /** TUI 底部信息行（metaRow）自定义有序段（`tui.statusLine`）；null = 走原有固定布局 */
  statusLine: string[] | null;
  /** `/settings statusline` 面板工作副本（打开/切换/排序时修改，Enter 保存、Esc 丢弃） */
  statusLineDraft: string[] | null;
  /** 待持久化的状态行配置（interactive 消费写回 `tui.statusLine`） */
  statusLineSave: string[] | null;
  /** 模型面板收藏（`provider/model` 键；OpenCode model-preference 对等） */
  favoriteModels: string[];
  /** 模型面板最近使用（最新在前） */
  recentModels: string[];
  /** 待持久化的模型偏好（interactive 消费写回 favoriteModels/recentModels） */
  modelPrefsSave: boolean;
  /** spinner 帧索引（-1 = 不显示） */
  spinnerIndex: number;
  /**
   * hero 横幅动画帧偏移（0-360，逐帧 +4 循环）：未开始对话时 rainbow 彩虹色随帧
   * 旋转（每行按行号错相 → 竖向流动渐变）。由 interactive 的动画定时器推进。
   */
  bannerHue: number;
  /** 点阵标志点击旋转的起始时间；0 为静止。 */
  markSpinStartedAt: number;
  /** 每次点击随机选择动作，记录上次动作避免连续重复。 */
  markSpinAxis: OmniMarkAxis;
  /**
   * 模型行 loading + esc 打断提示（会话进行中一直转；Esc 取消/会话结束消失）：
   * loading = 是否显示；loadingIndex = 当前帧（-1 = 隐藏）。由 TuiOutput
   * 的 startLoading/stopLoading 维护（独立于状态栏 spinner——流式期间
   * spinnerIndex 会被置 -1，loading 不受影响）。
   */
  loading: boolean;
  loadingIndex: number;
  /** 是否正在流式生成回答（显示光标在末尾） */
  generating: boolean;
  /**
   * 是否展开显示全部思考过程（点击思考行可单独切换；默认 true）。false = 每个思考
   * 段落折叠成一行 `+ thinking`。会话级状态（/clear 不清除），buildBody 渲染时读取。
   */
  thinkingExpanded: boolean;
  /**
   * 是否展示思考过程流（/thinking 命令切换；默认跟随配置 showThinking）。false =
   * buildBody 渲染时过滤掉所有 thinking 行（历史与新轮的思考都不显示，会话级 /clear
   * 不清除）；TuiOutput 同步停止建模块/写 chunk（数据仍捕获并落盘 .omni/last-thinking.md，
   * 重新打开即恢复显示）。
   */
  thinkingShow: boolean;
  /**
   * 是否展示当次 token 使用统计（/tokens 命令切换；默认 true）。false = buildBody
   * 渲染时过滤掉所有 tokens 行（历史与新轮的统计都不显示，会话级 /clear 不清除）；
   * onTurnEnd 仍照常插入（数据保留，重新打开即恢复显示）。
   */
  showTokens: boolean;
  /**
   * **单独展开**的思考行下标集合：折叠态（thinkingExpanded=false）下点击某条
   * `+ thinking` 摘要可只展开该条。下标 = state.lines 中的索引（流式 appendLine
   * 只追加不插入，下标稳定）；/thinking 切换或 /clear 清空。
   */
  expandedThinking: Set<number>;
  /**
   * **单独收起**的思考行下标集合：展开态（thinkingExpanded=true）下点击某条
   * `- thinking` 头行/内容可只收起该条（回到 `+ thinking`）。/thinking 切换或
   * /clear 清空。与 expandedThinking 互补——全局开关决定默认态，两个集合记录
   * 用户点击产生的反例（effective = thinkingExpanded ? !collapsed : expanded）。
   */
  collapsedThinking: Set<number>;
  inputLines: number;
  /** 当前工作目录（footer 左下角显示，超长中段省略） */
  cwd: string;
  /**
   * 可用模型名列表（顶层 model + config `models`；/model 面板列出）。
   * 由 interactive 从 runOpts.models 初始化；/model 切换时 state.model 变更。
   */
  models: string[];
  /** 可用模型端点元数据（provider/variants/reasoningEffortOptions；模型 Picker 分组/变体同选来源） */
  modelEndpoints: import('../client.js').ModelEndpoint[];
  /**
   * 会话标题（首轮对话结束后由模型自动概括生成，设为**终端窗口/标签页标题**
   * （setTerminalTitle，OSC 0），不显示在信息流里；null = 尚未生成/生成失败）。
   * 会话级状态，/clear 不清除；渲染层不读它，仅 interactive.ts 作「生成一次」的守卫。
   */
  sessionTitle: string | null;
  /**
   * 退出提示恢复命令（如 `omni -s <会话id>`）：交互循环 persistTurn 落盘真实消息后
   * 设置；/exit 或 Ctrl+C 退出、终端恢复后打印给用户（不空会话不提示）。
   */
  restoreHint: string | null;
  /** 会话累计 token 用量（footer 右下角显示，来自每次响应的 usage） */
  tokens: TokenUsage;
  /** 当前工作目录的 git 分支（非 git 目录为 null；TuiOutput 每轮刷新） */
  gitBranch: string | null;
  /** 当前流式的已生成 token / 纯生成耗时（onStreamProgress 写入，onLlmLap 折入累计后清零；
   * 底部会话平均速率含这部分增量，保证回答中与回答完同一口径） */
  liveTokens: number;
  liveGenMs: number;
  /**
   * 会话运行统计（footer 统计行：首 token/速率/缓存命中/输入输出）。
   * 由 TuiOutput 按事件累加（onLlmLap/onToolsLap/onUsage）。
   */
  stats: SessionStats;
  /**
   * 最近一次 LLM 请求的 prompt token（= 当前上下文大小；onUsage 每次覆盖——
   * 「从 LLM 消息内拿到」：流末 chunk 的 usage.prompt）。footer context 段显示。
   */
  lastPromptTokens: number;
  /** 当前模型 context 上限（config `limit.context`；interactive 按端点解析，未知为 0）。
   *  footer context 段在已知时显示 `上下文 {used}/{limit}`。 */
  contextLimit: number;
  /**
   * 终端主题设置（system/light/dark）与命名主题（OpenCode theme.name/mode 对等）：
   * system 时按 detectedTheme（终端实测）取色；themeName 决定命名色板叠加。
   */
  themeMode: TuiThemeMode;
  themeName: string;
  /** 主题面板确认后的持久化意图（interactive drain 写入 config.theme） */
  themeSave: { name: string; mode: TuiThemeMode } | null;
  /** 主题面板打开时的初始值（Esc 预览还原） */
  themeMenuInitial: { name: string; mode: TuiThemeMode } | null;
  /** 终端实测主题（OpenTUI 按背景亮度检测，OSC 查询；system 模式用） */
  detectedTheme: 'dark' | 'light';
  /** 当前打开的命令面板（null = 无面板；打开时键盘事件由面板消费） */
  menu: TuiMenu | null;
  /**
   * /copy 选择器的候选目标（仅 menu.id === 'copy' 有效）：
   * confirmMenu 确认时按 option.value 同步查找并写入剪贴板，关闭/确认后清空。
   */
  copyTargets: CopyTarget[] | null;
  /** TUI 全文查找状态（OpenCode session.find 对等；null = 未打开） */
  find: TuiFindState | null;
  /** TUI 键盘选区状态（按逻辑行选择转录文本；null = 未进入选择模式） */
  kbSelect: TuiKbSelectState | null;
  /** 原始输出模式（Codex toggle_raw_output 对等：关闭 Markdown 渲染，显示源文本） */
  rawMode: boolean;
  /** 剪贴板写入回调（默认 copyTextToClipboard；测试/探针可注入，避免触碰真实系统剪贴板） */
  copyText: ((text: string) => void) | null;
  /**
   * 全局命令面板（Ctrl+P，对标 OpenCode TUI / Codex 命令面板）：null = 关闭。
   * 独立模态浮层（复用 render.ts 的 menuOverlay），不写主输入框；打开期间
   * 全部按键由 palette.ts 的状态机消费，关闭后恢复输入焦点与草稿。
   */
  palette: TuiPalette | null;
  /**
   * 命令面板选中执行回调（runTuiInteractive 注入）：键盘 Enter 与鼠标点击共用，
   * 统一走现有 runCommand（含共享 Server 转发）和运行中延迟命令的 pending 排队。
   */
  paletteExecute?: (entry: PaletteEntry) => void;
  /**
   * 界面语言（/settings 语言面板切换；来自配置 language，tui-entry 初始化）。
   * 切换后界面 chrome 即时按新语言重绘（rows/render/output/commands 全部经 t()/tf()）。
   */
  language: TuiLang;
  /**
   * 待持久化的语言（/settings 语言面板 Enter 保存时写入，interactive 每轮消费并
   * 写入配置文件——应用已即时生效，这里只负责落盘；与 statuslineSave 同模式）。
   */
  languageSave: TuiLang | null;
  /**
   * 待持久化的默认模型名（/model <名称> 切换 / 面板确认时写入，interactive 每轮
   * 消费并写入配置文件顶层 model 字段——下次启动默认就是切换后的模型）。
   */
  modelSave: string | null;
  /** 模型选择时携带的明确 provider 组，避免同名模型产生歧义 */
  modelProvider: string | null;
  /**
   * /model 面板确认后的**即时应用**回调（runTuiInteractive 注入 syncModel）。
   * confirmMenu 是纯 state 操作拿不到运行时（键盘 Enter/数字与鼠标点选两条确认
   * 路径都经它）——记录切换意图后即刻调用：重建 client + footer 组名/思考级别/
   * 上下文上限随新模型刷新，不再等下一次提交（同 cancelRun 的 state 回调模式）。
   */
  applyModelSwitch?: () => void;
  /**
   * 面板确认意图即时排空回调（runTuiInteractive 注入 drainMenuIntents）。
   * /session /rewind /mcp /skill /context 面板确认只记意图——键盘/鼠标确认路径
   * 调它立即消费（加载/回滚/重建不等下一次提交）；run 在飞时内部跳过，循环开头兜底。
   */
  drainMenuIntents?: () => void;
  /**
   * 待持久化的思考级别（/variants 面板确认时写入，interactive 每轮消费并写入
   * 配置文件顶层 reasoningEffort 字段——下次启动仍是切换后的思考级别）。
   */
  variantsSave: string | null;
  /**
   * 命令输出面板（所有 / 命令的输出窗口；null = 无）。
   * 独立浮层（绝对定位居中），不占内容流——命令输出不再写进对话流（用户要求）。
   * 打开时键盘事件由面板消费（↑/↓ 滚动、Esc/Enter 关闭）。
   */
  cmdPanel: CmdPanel | null;
  /** 命令联想列表（null = 不显示；paint 时按输入框文本刷新） */
  cmdSuggest: CmdSuggestion | null;
  /**
   * @ 提及文件选择列表（null = 不显示；paint 时按光标前最后一个 @ 后的文本刷新）。
   * 与命令联想互斥（/ 开头显示命令联想，否则含 @ 时显示提及）；共用同一个浮层。
   */
  mention: MentionSuggestion | null;
  /**
   * 用户按 Esc 关闭提及时的「atIndex:query」键（非 null = 保持隐藏）。
   * 文本变化（atIndex/query 改变）→ 提及恢复；同文本重绘不复活（与命令联想同理）。
   */
  mentionDismissedKey: string | null;
  /**
   * 计划模式（/plan 切换）：只读调研，不修改文件。
   * 会话级状态（/clear 不清除）；footer 模型行模式前缀显示 `Plan`（普通为 `Build`）；
   * interactive 每轮把它同步进 runOpts.planMode（loop 据此过滤只读工具 + 系统提示）。
   */
  planMode: boolean;
  /**
   * 安全权限档位（/permission 切换）：低=read / 中=safe / 高=ask / 全量=full。
   * 会话级状态；interactive 每轮同步进 runOpts.permission 并 setTier 到共用闸门。
   */
  permission: PermissionTier;
  /**
   * 当前模型思考级别（/variants 切换；reasoning_effort，如 low/medium/high）。
   * 会话级状态；interactive 每轮同步进 runOpts.reasoningEffort（loop 请求带上）。
   */
  reasoningEffort: string;
  /**
   * 当前选中的命名 variant（1.0 P0-3，/variants 面板选「命名叠加层」后记录 id；
   * interactive 每轮同步进 runOpts.activeVariant——loop 把该 variant 的
   * body/headers/effort deep-merge 进请求）。null = 未选命名变体。
   */
  activeVariant: string | null;
  /** /variants 面板支持的思考级别选项（来自配置 reasoningEffortOptions） */
  reasoningEffortOptions: string[];
  /**
   * /session 面板确认的会话 id（TUI 面板选择后只记录意图，interactive 每轮
   * 异步加载并恢复该会话——confirmMenu 是纯 state 操作拿不到回调，与 /model 同模式）。
   * 非 null 时 interactive 在处理完恢复后置 null。
   */
  sessionPick: string | null;
  /**
   * /context 面板确认项（tokens 数字符串 / 'clear' 清除覆盖；interactive 每轮消费，
   * 落盘 + 同步运行时，与直接键入同语义）。
   */
  contextLimitSave: string | null;
  /**
   * /rewind 面板确认的检查点序号（TUI 面板选择后只记录意图，interactive 每轮
   * 异步回滚——confirmMenu 是纯 state 操作拿不到回调，与 /session 同模式）。
   * 非 null 时 interactive 在处理完回滚后置 null。模式见 rewindMode（默认 code）。
   */
  rewindPick: number | null;
  /** /rewind 待选模式（检查点面板选中后开模式菜单；模式菜单确认后与 rewindPick 一起消费） */
  rewindPending: number | null;
  /** /rewind 恢复模式（code/chat/both；直接键入 /rewind <N> --both 时由命令层写入） */
  rewindMode: string | null;
  /**
   * /mcp 面板确认项（srv:<name> 查看详情 / __reconnect__ 重连全部；interactive 每轮消费）。
   * 非 null 时 interactive 在处理完后置 null。
   */
  mcpPick: string | null;
  /**
   * /skill 面板确认的技能名（interactive 每轮加载完整内容并输出到命令面板）。
   * 非 null 时 interactive 在处理完后置 null。
   */
  skillPick: string | null;
  /**
   * /tasks（子代理任务中心）面板确认的子代理 id（interactive 每轮渲染 transcript
   * 明细到命令面板；已完成的子代理顺带把 `/tasks resume <id> ` 预填输入框）。
   * 非 null 时 interactive 在处理完后置 null。
   */
  tasksPick: string | null;
  /**
   * /settings 菜单确认「环境诊断」项的意图（confirmMenu 是纯 state 操作拿不到
   * ctx——只记录意图，interactive 每轮消费后调 runCommand('/settings doctor')）。
   * 非 null 时 interactive 在每轮命令分发前执行诊断并置 false。
   */
  doctorPending: boolean;
  /** 输入框当前文本（repaintTree 同步，buildBody/联想共用） */
  inputText: string;
  /** Vim 键位模式（config vimMode / `/vim on`）：normal 模式下 h/j/k/l 等由交互层消费 */
  vimMode: boolean;
  /** Vim 当前是否处于插入模式（true = 正常输入；false = normal） */
  vimInsert: boolean;
  /** Vim 多键前缀（d/c/y/g） */
  vimPending: string;
  /** Vim 行寄存器（yy/p） */
  vimRegister: string;
  /**
   * 后台子代理运行台账（2026-09 FLT）：onSubagentEvent 带 background 标记时维护，
   * `/tasks` 面板展示（运行中/完成/失败 + 耗时），结果由主循环注入对话。
   */
  backgroundRuns: Array<{
    id: string;
    name: string;
    status: 'running' | 'ok' | 'err';
    startedAt: number;
    durationMs?: number;
    seq?: number | null;
  }>;
  /**
   * 用户按 Esc 关闭联想时的输入框文本（非 null = 保持隐藏）。
   * 文本一旦变化（继续输入/删除）→ 联想恢复；同文本重绘不复活列表。
   * 避免 repaintTree 每次按 inputText 重新生成列表导致 Esc 失效。
   */
  cmdSuggestDismissedText: string | null;
  /** 工具调用审批卡片（安全护栏）：非空时内容流末尾渲染审批卡（y 批准 / n 拒绝 / 点击左右半区） */
  approval: TuiApproval | null;
  /** ask_user 提问面板（输入区上方；非空 = 等待用户选择） */
  ask: TuiAsk | null;
  /**
   * ask_user 面板的 resolver（TuiOutput 挂载；startTui 字母键 / interactive Enter
   * 自定义提交消费；resolve 后自动展示队列下一条）。null = 面板已关闭。
   */
  askResolve: ((r: AskResult | null) => void) | null;
  /**
   * ask 面板刚消费了一次 Esc（startTui ask 按键 handler 置位：Esc = 取消提问）。
   * interactive 的 Esc=取消运行分支读它跳过取消（取消提问 ≠ 取消对话），读后复位。
   * 与 approvalKeyJustConsumed 同模式（ask handler 先于 interactive 订阅执行）。
   */
  askKeyJustConsumed: boolean;
  /**
   * 审批卡片刚消费了一次 Esc（startTui 审批按键 handler 置位：Esc = 拒绝审批）。
   * interactive 的 Esc=取消运行分支读它跳过取消（拒绝审批 ≠ 取消对话），读后复位。
   * 审批 handler 先于 interactive 的 keypress 订阅执行（注册顺序），故能可靠传递。
   */
  approvalKeyJustConsumed: boolean;
  /**
   * Agent 正在运行（runAgent 执行中）。interactive 在每轮 runAgent 前后维护。
   * 运行中提交的消息进入待发送列表 pending（Enter=queue 追加末尾 / Cmd|Ctrl+Enter=steer 插最前）。
   */
  running: boolean;
  /**
   * 取消回调（interactive 注册：abort 当前流式响应；Esc 取消与运行中 Ctrl+Enter（steer）调用；
   * 运行结束后置 null）。放 state 上让命令层无需反向依赖 interactive 即可取消。
   */
  cancelRun: (() => void) | null;
  /**
   * 停止指定 delegate 子代理（interactive 注册：按工具配对 seq 调 runOpts.stopSubagent）。
   * 卡片运行中点击「停止」调用——只停该子代理，不影响主循环/其它并行卡片。
   * 空闲置 null。缺省 null = 无停止入口（非交互/单任务）。
   */
  stopSubagent: ((seq: number) => void) | null;
  /**
   * 待发送消息（运行中提交，显示在输入框正上方小视图——与灰色块一起钉在视口底部）：
   * 顺序即发送顺序——steer（打断）消息在插入时放最前（unshift），queue 追加在末尾，
   * 回合结束后 interactive 按 shift() 消费（打断优先）。每条带 mode 徽标（· queue / ↑ steer）；
   * 用户在消息进入对话前可用 ↑/↓ 选中、←/→ 排序、Backspace/Delete 删除、Enter 编辑。
   */
  pending: PendingMessage[];
  /** 待发送列表中高亮的消息下标（-1 = 无，输入框为焦点；点击/↑ 进入选择） */
  pendingSelected: number;
  /** 待发送消息 id 递增（编辑替换时保持稳定身份） */
  pendingSeq: number;
  /**
   * 任务清单（todo_write 工具更新，RunOptions.onTodo 镜像进来）：显示在输入框
   * 正上方小视图（todoBox，与待发送区/灰色块一起钉底）——✓ 完成 / ▸ 进行中 / · 待办。
   */
  todoList: { content: string; status: 'in_progress' | 'completed' | 'pending' }[];
  /**
   * 运行中的 delegate 子代理（输入框正上方 command 样式面板逐条显示，不占对话流）：
   * onToolStep(delegate) 入列、onSubagentEvent 更新状态/明细、完成（end/tool.result）后
   * 移出并往对话流 push 结果卡。seq = 工具配对序号（事件/停止精确路由）。每条可点击
   * 就地展开明细（思考/工具）+ ⏹ 停止。
   */
  delegateRuns: DelegateRun[];
  /** 本次提交的模式：keypress 检测 Enter（queue）/ Cmd|Ctrl|Option+Enter（steer）写入，
   * submit 回调消费后重置为 queue。运行中提交处理据此分流。
   */
  submitMode: 'queue' | 'steer';
  /**
   * 审批结果回调（TuiOutput.requestApproval 注入；渲染层/按键层调用后由
   * TuiOutput 置 null）。放 state 上让 startTui（鼠标）与 interactive（按键）
   * 无需反向依赖 TuiOutput 即可完成审批。
   */
  approvalResolve: ((res: ApprovalResponse) => void) | null;
  /**
   * 右上角 toast（Alert notification）：非空 = 显示（短暂后自动消失）；
   * 由 pushToast 设置，repaintTree 每帧检查 expiresAt 过期清除。
   * 覆盖：拖选复制成功（✓ 已复制）、模型/思考级别切换、命令面板短结果、错误提示。
   */
  toast: TuiToast | null;
  /** 通知中心（分类/未读；OpenCode attention/session-tabs unread 对等） */
  notifications: TuiNotification[];
  notificationSeq: number;
  /**
   * 触发一次重绘的回调（TuiOutput 构造时注入 schedulePaint；pushToast 的
   * 自动消失定时器用它清除 toast——无其它事件驱动时也能按时消失）。
   */
  schedulePaint: (() => void) | null;
}

export function createTuiState(): TuiState {
  return {
    lines: [],
    status: '',
    model: '',
    provider: '',
    version: '',
    scrollTop: null,
    scrollIntent: null,
    shortcutPrefix: false,
    keymap: resolveKeymap(),
    keymapCapture: null,
    statusLine: null,
    statusLineDraft: null,
    statusLineSave: null,
    favoriteModels: [],
    recentModels: [],
    modelPrefsSave: false,
    spinnerIndex: -1,
    bannerHue: 0,
    markSpinStartedAt: 0,
    markSpinAxis: 'center',
    loading: false,
    loadingIndex: -1,
    generating: false,
    thinkingExpanded: true,
    thinkingShow: true,
    showTokens: true,
    expandedThinking: new Set(),
    collapsedThinking: new Set(),
    inputLines: 1,
    cwd: process.cwd(),
    models: [],
    modelEndpoints: [],

    activeVariant: null,    sessionTitle: null,
    restoreHint: null,
    tokens: { prompt: 0, completion: 0, total: 0 },
    gitBranch: null,
    liveTokens: 0,
    liveGenMs: 0,
    stats: { turns: 0, steps: 0, llmMs: 0, toolsMs: 0, firstTokenSum: 0, firstTokenCount: 0, genMs: 0, cached: 0 },
    // 最近一次 LLM 请求的 prompt token（= 当前上下文大小，onUsage 每次覆盖）+
    // 当前模型 context 上限（config limit.context；interactive 按端点解析）
    lastPromptTokens: 0,
    contextLimit: 0,
    themeMode: 'system',
    themeName: 'opencode',
    themeSave: null,
    themeMenuInitial: null,
    detectedTheme: 'dark',
    menu: null,
    copyTargets: null,
    find: null,
    kbSelect: null,
    rawMode: false,
    copyText: null,
    palette: null,
    language: 'zh',
    languageSave: null,
    modelSave: null,
    modelProvider: null,
    variantsSave: null,
    cmdPanel: null,
    cmdSuggest: null,
    mention: null,
    mentionDismissedKey: null,
    planMode: false,
    permission: 'safe',
    reasoningEffort: '',
    reasoningEffortOptions: ['low', 'medium', 'high', 'xhigh', 'max'],
    sessionPick: null,
    contextLimitSave: null,
    rewindPick: null,
    rewindPending: null,
    rewindMode: null,
    mcpPick: null,
    skillPick: null,
    tasksPick: null,
    doctorPending: false,
    inputText: '',
    vimMode: false,
    vimInsert: true,
    vimPending: '',
    vimRegister: '',
    backgroundRuns: [],
    cmdSuggestDismissedText: null,
    approval: null,
    approvalKeyJustConsumed: false,
    approvalResolve: null,
    ask: null,
    askResolve: null,
    askKeyJustConsumed: false,
    running: false,
    cancelRun: null,
    stopSubagent: null,
    pending: [],
    pendingSelected: -1,
    pendingSeq: 0,
    todoList: [],
    delegateRuns: [],
    submitMode: 'queue',
    toast: null,
    notifications: [],
    notificationSeq: 0,
    schedulePaint: null,
  };
}

/** 追加一个段落 */
export function pushLine(state: TuiState, line: TuiLine): void {
  state.lines.push(line);
}

/**
 * 打开命令面板（runCommand 分发前调用，设定标题；面板打开后命令输出用 pushCmdLine 追加）。
 * 覆盖已有面板（新一轮命令重置输出）。
 */
export function openCmdPanel(state: TuiState, title: string): void {
  state.cmdPanel = { title, lines: [], scroll: 0 };
}

/**
 * 追加一行到命令面板（不存在则创建，标题默认「命令」）。
 * 命令输出统一走这里——**不进对话流**（用户要求所有 command 独立窗口）。
 * 兼容传 TuiLine（只取 text；kind 颜色在面板里不区分，统一面板样式）。
 */
export function pushCmdLine(state: TuiState, line: TuiLine | string, title?: string): void {
  const text = typeof line === 'string' ? line : line.text;
  if (!state.cmdPanel) state.cmdPanel = { title: title ?? '命令', lines: [], scroll: 0 };
  state.cmdPanel.lines.push(text);
}

/** 若最后一段 kind 相同则追加文本，否则新起一段（用于流式内容累积） */
export function appendLine(state: TuiState, kind: TuiLineKind, text: string): void {
  const last = state.lines[state.lines.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    state.lines.push({ kind, text });
  }
}

/** 清空全部内容行（/clear 命令） */
export function clearLines(state: TuiState): void {
  state.lines.length = 0;
  state.scrollTop = null;
  state.scrollIntent = null;
  state.expandedThinking.clear(); // 行下标失效，单独展开/收起标记一并清空
  state.collapsedThinking.clear();
}
