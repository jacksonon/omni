/**
 * TUI 渲染层（命令式，不依赖 solid 响应式）。
 *
 * 背景：OpenTUI 的 solid 集成在此环境存在 JSX 转换时序问题（入口文件在
 * preload 注册插件前就被转换），信号变更无法触发重绘。因此这里直接用
 * @opentui/core 的 renderable 构建渲染树，状态变更后显式调用 loop() 重绘。
 *
 * 业务划分（结构拆分，按职责分层）：
 *   · layout.ts —— 布局常量 + 按显示列数的折行/截断数学（不依赖 OpenTUI）
 *   · theme.ts  —— 主题色板与取色（system/light/dark）
 *   · rows.ts   —— 状态 → 内容行（buildBody/computeRows/点击命中，纯函数）
 *   · render.ts —— 渲染编排：mountTree（建树）/ repaintTree（细胞池复用重绘）/
 *                  applyRowToCell（行 → 单元格原位更新）/ startTui（事件编排）
 *
 * 布局（交互模式，纵向 flex，无边框/标题）：
 *   ▍你好（白字灰底）                      ← 内容行（用户消息带蓝细线+灰底）
 *   💭 思考…
 *   ...（内容不足时此处留空）
 *   等待输入…                              ← 状态栏（灰块上方）
 *   ⏳ 待发送（3 · ↑ 1 打断）  ← 待发送小视图（灰块正上方，钉底）：· queue / ↑ steer
 *     · 排队消息 / ↑ 打断消息      ↑/↓ 选中 · ←/→ 排序 · Enter 编辑 · Del 删除
 *   ╭──────────────────────────────╮ ← 灰色块（16px 圆角；输入框 + 模型行）
 *   ▍ 输入消息，Enter 发送…         │ 多行输入框（▍ 蓝色细线贴左缘、竖跨整块）
 *   ▍ Build · grok-4.5 demo · medium · ⠹ esc interrupt │ 模型行（模式/模型/组/级别 + 速率右侧 loading/esc 打断提示）
 *   ╰──────────────────────────────╯
 *   首 token 平均 6.5s · 112 tok/s| …    ← 统计行（仅统计内容，对齐可配；loading/esc 已入模型行）
 * 灰色块（输入框 + 模型行，淡灰色背景，四边 16px 圆角）与对话流区分；
 * 左侧**蓝色细线（▍，与对话流用户消息同款）**贴左缘、**竖跨整个灰色背景**（含上下
 * 圆角边框行，用户要求：高度 = 边框 2 + 输入 inputLines + 间距 1 + 模型 1 = inputLines+4，
 * 显式 height 钉住 + marginTop/Bottom:-1 溢出到边框行，不撑大灰块）；高度低（paddingY 0，
 * 输入框与模型行之间留 1 行间距，灰块 = 圆角边框 2 + 输入 inputLines + 间距 1 + 模型 1 = inputLines+4）。
 * 模型行（**左对齐**——用户要求从右侧移到左侧显示）显示当前模型 + 思考强度（思考强度用稍淡颜色）
 * + 速率右侧的 loading/esc 打断提示（会话进行中转圈 + `esc interrupt`，`·` 分隔符仅 loading 时显示）。
 * 运行中提交分流：Enter = queue（追加待发送列表末尾）；Cmd/Ctrl/Super/Option+Enter = steer
 *（插入最前，打断当前回合优先执行）；Esc 取消当前对话。待发送小视图显示在**灰色块正上方**
 *（与灰块一起钉在视口底部，位置确定不随内容浮动），每条带 mode 徽标（·/↑）；
 * 可 ↑/↓ 选中、←/→ 排序、Enter 编辑、Backspace/Delete 删除、Esc/继续输入退出。
 * 发送/取消按钮已移除（TUI 无点击交互）。
 * 灰块外底行（输入区下方）：左[文件夹] …… 右[输入/输出 · 缓存 · 上下文用量]——
 * 输入/输出与缓存从模型行移到右侧上下文用量左侧（dim 色），回答中左侧也保持显示文件夹。
 * 通过 marginTop:auto 吸收剩余空间，始终固定在视口最底部。单次任务模式
 * （无输入框）时仅状态栏，无灰色块与统计行。
 *
 * 命令联想列表（输入 / 时）是**独立浮层**（suggestBox）：绝对定位 + 面板底色，
 * 悬停在输入框（灰色块）上方，不占内容流、不挤动对话（用户要求独立界面）；
 * 非模态，可继续输入；↑/↓ 高亮、Tab/Enter/鼠标点击填入。
 */
import {
  BoxRenderable,
  StyledText,
  TextAttributes,
  TextRenderable,
  TextareaRenderable,
  createCliRenderer,
  createTextAttributes,
  parseColor,
} from '@opentui/core';
import type { RenderContext } from '@opentui/core';
import { openInEditor } from '../agent/report.js';
import { commandSuggestions, confirmMenu, findCommand, scheduleCmdPanelAutoClose } from './commands.js';
import { logCrash } from './crashlog.js';
import { copyTextToClipboard, dim } from '../ui.js';
import { t, tf } from './i18n.js';
import { detectMention, insertMention, listMentionCandidates } from './mention.js';
import { ACCENT_BAR, CONTENT_PAD, contextPercent, displayOffsetToCharIndex, estimateInputLines, fitCount, formatCompact, formatContextUsage, formatCostUsd, formatMiniBar, sessionAvgRate, truncatePathHead } from './layout.js';
import { effortColor, hslToHex, isLightTheme, modeCycleColor, themeColor, themeFor, type TuiTheme } from './theme.js';
import { SPINNER_FRAMES, pushLine, pushToast, type CmdSuggestion, type MentionSuggestion, type TuiState } from './state.js';
import { movePaletteSelection } from './palette.js';
import { buildCustomStatusLine } from './statusline.js';
import { findBarText, selectionBarText } from './transcript.js';
import { editPending } from './pending.js';
import { inlineMathToText } from './markdown.js';
import { buildAskResult } from '../tools/ask.js';
import { visualWidth } from './width.js';
import {
  abovePadCarrier,
  askPanelWindow,
  cmdPanelRows,
  computeRows,
  delegatePanelRows,
  hitTestApproval,
  hitTestCard,
  hitTestThinking,
  hitTestTokens,
  markRowSelected,
  menuPanelRows,
  modelMenuRows,
  palettePanelRows,
  selectionMoved,
  selectionText,
  type CardRect,
  type Row,
  type RowStyle,
  type TuiSelection,
} from './rows.js';

// 行构建与命中判定（纯函数层）对 render 的调用方保持原有导出面（快照测试等）
export {
  abovePadCarrier,
  buildBody,
  computeRows,
  hitTestApproval,
  hitTestCard,
  hitTestThinking,
  hitTestTokens,
  menuPanelRows,
  palettePanelRows,
  rowStyle,
  type CardRect,
  type Row,
  type RowStyle,
} from './rows.js';
export { themeColor, themeFor, isLightTheme, type TuiTheme } from './theme.js';

import { randomOmniMarkAxis, omniMarkFrame, OMNI_MARK_ROWS, OMNI_MARK_SPIN_MS } from './omni-mark.js';

const OMNI_BANNER = omniMarkFrame();
const HERO_LINES = OMNI_MARK_ROWS;

export interface TuiSession {
  /** 立即重绘一帧（状态变更后调用） */
  paint(): Promise<void>;
  /** 退出全屏（恢复终端） */
  stop(): Promise<void>;
  /** 交互模式的输入框（多行 Textarea；单次任务模式为 null） */
  input: TextareaRenderable | null;
  /**
   * 订阅每次按键（返回取消订阅函数）。
   * 全局监听先于输入框（renderable）执行，回调可调用 preventDefault() 阻止输入框处理该键。
   */
  onKeyPress(cb: (key: TuiKey) => void): () => void;
  /**
   * 订阅空输入 Ctrl+C 请求退出事件（interactive.ts 注入清理逻辑：取消运行中任务、
   * 跳出主循环、落盘 autoMemory/session 后由入口统一 stop；未注册时回退直接退出）。
   */
  onExit?(cb: () => void): () => void;
  /** 订阅终端焦点变化（OpenTUI renderer focus/blur 事件；终端 attention 通知用） */
  onFocusChange?(cb: (focused: boolean) => void): () => void;
}

/** 按键事件（KeyEvent 的结构化子集，含阻止派发能力） */
export interface TuiKey {
  name: string;
  sequence: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  super?: boolean;
  /** Alt/Option（OpenTUI 里 Option 键记作 option，与 meta 同源但 kitty 协议下可独立） */
  option?: boolean;
  /** 先注册的审批/提问处理器已消费此键时，后续交互监听不得再次分发。 */
  readonly defaultPrevented?: boolean;
  /** 阻止后续 renderable（输入框）处理该按键 */
  preventDefault(): void;
  stopPropagation(): void;
}

/** 渲染树：根 Box + 内容文本节点 + 灰色块（输入框/模型/按钮）+ 统计行 + 状态栏 */
export interface TuiTree {
  root: BoxRenderable;
  cells: TextRenderable[];
  status: TextRenderable;
  /** Omni 标题（hero 模式——未开始对话时居中显示在输入区上方；正常模式隐藏） */
  omniTitle: BoxRenderable | null;
  /** 横幅文字行（OMNI_BANNER 每行一个 TextRenderable；按行错相彩虹色单独设 fg） */
  omniCells: TextRenderable[];
  /** 底部固定块（ask + 待发送区 + 灰色块）：hero 模式去 marginTop:auto 让根 justifyContent 居中 */
  bottomBlock: BoxRenderable | null;
  /** 灰色块（输入行 + 模型行，交互模式非 null；单次任务模式为 null） */
  footerBox: BoxRenderable | null;
  /** 灰块外底行（文件夹/上下文，输入区下方，左右分别与输入区对齐） */
  metaRow: BoxRenderable | null;
  /** 灰块外底行左侧：文件夹全路径（分支）——精简无图标；回答中也保持显示（loading 已移入模型行） */
  metaLeft: TextRenderable | null;
  /** 自定义状态行（`tui.statusLine` 配置时使用；缺省隐藏，见 src/tui/statusline.ts） */
  metaCustom?: TextRenderable | null;
  /** 灰块外底行弹性间隔（把右侧段推到行尾，与输入区右对齐） */
  metaSpacer: BoxRenderable | null;
  /** 灰块外底行右侧：上下文用量（迷你条 + `18.3K/128K (19%)`；无用量时隐藏） */
  metaCtx: TextRenderable | null;
  /** 灰色块左侧蓝色细线（▍，与对话流用户消息同款）：紧贴左缘、竖跨整个灰色背景（含上下边框行） */
  blueLine: TextRenderable | null;
  input: TextareaRenderable | null;
  /** 模型行 / 思考强度 / 会话平均速率 / loading+esc 打断提示（repaintTree 每次刷新内容） */
  footerModel: TextRenderable | null;
  /** 模式前缀（Build/Plan，独立着色：Build 青 / Plan 洋红，避开思考级别色阶；repaintTree 每次按 planMode 刷新） */
  footerMode: TextRenderable | null;
  /** 思考级别（`· medium`，按级别强度着色 effortColor；未设置思考级别时为空） */
  footerEffort: TextRenderable | null;
  /** 会话累计平均速率（`· 167 tok/s`，含 live 增量；无数据时隐藏） */
  footerAvg: TextRenderable | null;
  /** loading + esc 打断提示（`· ⠹ esc interrupt`；会话进行中显示在速率右侧，spinner 帧随 loadingIndex 推进） */
  footerLoad: TextRenderable | null;
  /** 输入/输出精简文本（`输入 X · 输出 Y`；灰块外底行右侧、上下文用量左侧；无数据时隐藏） */
  footerIO: TextRenderable | null;
  /** 缓存命中（`缓存 N%`；灰块外底行右侧、上下文用量左侧；无缓存数据时隐藏） */
  footerCache: TextRenderable | null;
  /** 会话累计成本（`$0.0234`，4 位小数；loop estimator 随 usage 附带，无估算时隐藏） */
  footerCost: TextRenderable | null;
  /** 待发送消息区（输入框上方小视图：显示 queue/steer 消息，回合结束后按序发送；可选中/排序/删除/编辑） */
  queueBox: BoxRenderable | null;
  queueCells: TextRenderable[];
  /** 任务清单小视图（输入框上方、待发送区上方：todo_write 更新实时显示 ✓/▸/·） */
  todoBox: BoxRenderable | null;
  todoCells: TextRenderable[];
  /**
   * 运行中 delegate 面板（输入框正上方、todo/待发送区上方：command 样式——footerBg
   * 底 + 左侧深灰竖线；每条运行中 delegate 一行，点击展开明细 + ⏹ 停止）。
   */
  delegateBox: BoxRenderable | null;
  delegateCells: TextRenderable[];
  /** delegate 面板内部行 → 动作映射，屏幕命中坐标由已布局细胞 screenY 实时计算 */
  delegateRowMap: Map<number, { run: number; kind: 'toggle' | 'stop' }>;
  /** 每次访问按已布局细胞 screenY 返回：delegate 面板行的屏幕 y → 动作（toggle 展开/收起 · stop 停止） */
  delegateRects: Map<number, { run: number; kind: 'toggle' | 'stop' }>;
  /** 待发送区内部行 → pending 下标映射，屏幕命中坐标由已布局细胞 screenY 实时计算 */
  pendingRowMap: Map<number, number>;
  /** 每次访问按已布局细胞 screenY 返回：待发送消息行的屏幕 y → pending 下标 */
  pendingRects: Map<number, number>;
  /** 每次重绘刷新：卡片 id → 本次可见的屏幕 y 范围（点击命中用） */
  cardRects: Map<number, CardRect>;
  /** 每次重绘刷新：思考折叠摘要/单独展开行的屏幕 y → state.lines 下标（点击单独展开/收起） */
  thinkingRects: Map<number, number>;
  /** 每次重绘刷新：token 统计模块行的屏幕 y → state.lines 下标（点击展开/收起汇总明细） */
  tokensRects: Map<number, number>;
  /** 每次重绘刷新：本地文件链接行的屏幕 y → 该行内可点击跨度（行内起始列/显示宽度/绝对路径；点击外部编辑器打开） */
  fileRects: Map<number, { col: number; width: number; path: string }[]>;
  /** 每次重绘刷新：审批卡片本次可见的屏幕 y 范围（点击批准/拒绝用；无审批为 null） */
  approvalRect: { top: number; bottom: number } | null;
  /** 每次重绘刷新：审批卡片 `[y] 批准 [n] 拒绝` 提示行的屏幕 y（仅点击该行才解析审批） */
  approvalHintY: number | null;
  /** 命令联想 / @ 提及列表（独立浮层：圆角方框 + 背景，绝对定位悬停在输入框上方，不占内容流；非模态） */
  suggestBox: BoxRenderable | null;
  suggestCells: TextRenderable[];
  /** 联想浮层本次可见的屏幕 y 区间（0-based 事件坐标；鼠标点击命中/穿透判定用） */
  suggestRect: { top: number; bottom: number } | null;
  /** 联想浮层内部行 → items 下标映射（-1 = ↑/↓ 提示行，不可点击；点击命中用） */
  suggestRowMap: number[];
  /** 命令选择浮层（通用菜单 + Ctrl+P 全局命令面板共用：绝对定位，不占用内容流） */
  menuOverlay: BoxRenderable | null;
  menuCells: TextRenderable[];
  /** 菜单浮层左侧深灰竖线（同输入区蓝线写法，独立渲染列） */
  menuBar: TextRenderable | null;
  /** 浮层内部行 → 当前来源的可选下标映射（-1 = 标题/搜索/提示/分组行，不可点击） */
  menuRowMap: number[];
  /** menuRowMap 的来源：防止 palette ↔ menu 切换的同一帧间隙误用旧下标 */
  menuRowMapKind: 'none' | 'menu' | 'palette';
  /** 命令输出面板浮层（所有 / 命令的独立窗口：绝对定位居中，不占用内容流/不参与滚动） */
  cmdPanelOverlay: BoxRenderable | null;
  /** 命令输出面板内容列（供 cmdPanelCells 按需惰性扩容，避免超高终端截断） */
  cmdPanelContent: BoxRenderable | null;
  cmdPanelCells: TextRenderable[];
  /** 命令输出面板左侧深灰竖线（同输入区蓝线写法，独立渲染列） */
  cmdPanelBar: TextRenderable | null;
  /** ask_user 提问面板（bottomBlock 内、待发送区上方：问题 + 选项 + 提示；非空时可见） */
  askBox: BoxRenderable | null;
  askCells: TextRenderable[];
  /** 提问面板内部行 → 交互类型，屏幕命中坐标由已布局的细胞计算。 */
  askRowMap: Map<number, { kind: 'opt' | 'custom' | 'confirm'; idx?: number }>;
  /** 每次重绘刷新：ask 面板行的屏幕 y → 行类型（鼠标点击勾选/确认用） */
  askRects: Map<number, { kind: 'opt' | 'custom' | 'confirm'; idx?: number }>;
  /**
   * 本次可见的内容行（computeRows 结果，含滚动提示/窗口），供拖选字符级定位
   * （x → 行内列 → 字符）与 up 时提取选区文本。每次重绘刷新。
   */
  lastRows: Row[];
  /**
   * 拖选选区（字符级精选取中）：非 null = 正在/刚完成一次拖选。
   * 坐标用内容行下标 + 显示列（相对行首），渲染/提取都按它。
   * up 时若 selectionMoved 为 false（纯点击）则清除不复制。
   */
  sel: TuiSelection | null;
  /** 右上角 toast 浮层（扁平无边框：图标着色 + 正文 dim，不压内容） */
  toastBox: BoxRenderable | null;
  toastIcon: TextRenderable | null;
  toastCell: TextRenderable | null;
}

/** 建树（首帧）：根 Box（无边框）+ 输入框 + 状态栏挂到 root 下，内容行由 repaintTree 维护 */
export function mountTree(ctx: RenderContext, state: TuiState, opts?: { withInput?: boolean }): TuiTree {
  const theme = themeFor(state);
  const root = new BoxRenderable(ctx, {
    flexGrow: 1, // 撑满视口高度，让输入框的 marginTop:auto 能把剩余空间吸收到内容区下方
    flexDirection: 'column',
    paddingX: 1,
    paddingY: 1,
    // 内容区背景：亮色模式白色（修复界面整体仍黑）；深色不设置 = 透终端底色（现状）
    ...(theme.background ? { backgroundColor: theme.background } : {}),
  });
  (ctx as unknown as { root: BoxRenderable }).root.add(root);
  let footerBox: BoxRenderable | null = null;
  let blueLine: TextRenderable | null = null;
  let input: TextareaRenderable | null = null;
  let footerModel: TextRenderable | null = null;
  let footerMode: TextRenderable | null = null;
  let footerEffort: TextRenderable | null = null;
  let footerAvg: TextRenderable | null = null;
  let footerLoad: TextRenderable | null = null;
  let metaRow: BoxRenderable | null = null;
  let metaLeft: TextRenderable | null = null;
  let metaCustom: TextRenderable | null = null;
  let metaSpacer: BoxRenderable | null = null;
  let metaCtx: TextRenderable | null = null;
  /** 输入/输出 · 缓存（灰块外底行右侧、上下文用量左侧；随 metaRow 创建） */
  let footerIO: TextRenderable | null = null;
  let footerCache: TextRenderable | null = null;
  /** 会话累计成本（灰块外底行最右侧；随 metaRow 创建） */
  let footerCost: TextRenderable | null = null;
  let queueBox: BoxRenderable | null = null;
  const queueCells: TextRenderable[] = [];
  let todoBox: BoxRenderable | null = null;
  const todoCells: TextRenderable[] = [];
  let delegateBox: BoxRenderable | null = null;
  const delegateCells: TextRenderable[] = [];
  let askBox: BoxRenderable | null = null;
  const askCells: TextRenderable[] = [];
  if (opts?.withInput) {
    // 灰色块：淡灰背景（按主题），整块行布局——蓝色细线贴左缘竖跨整块，
    // 右侧内容列（输入框 + 模型行）。auto 上边距吸收内容区剩余空间：
    // 无论内容多少，灰色块都钉在视口底部。
    footerBox = new BoxRenderable(ctx, {
      flexDirection: 'row',
      alignItems: 'stretch',
      // marginTop:auto 已上移到底部固定块（bottomBlock）——待发送消息区 + 灰色块
      // 一起钉底（否则自由空间会落在待发送区下方、把它推到内容区位置）
      backgroundColor: theme.footerBg,
      // 16px 圆角：OpenTUI 无 borderRadius——用 rounded 边框 + 同色边框线模拟：
      // 边框字符背景透明，圆角（╭╮╰╯）外露出终端底色形成圆角；边框线本身与背景同色不可见
      border: true,
      borderStyle: 'rounded',
      borderColor: theme.footerBg,
    });

    // 左侧蓝色细线（▍ 3/8 块，与对话流用户消息左侧同款）：**紧贴灰块左缘**、竖跨整块。
    // marginLeft:-1 把细线拉到圆角边框列上（边框线同色不可见，细线盖住边框格 →
    // 与用户消息的 ▍ 一样贴块左缘；探针实测负 margin 生效）。高度（inputLines + 4 =
    // 圆角边框 2 + 输入 + 间距 1 + 模型行）由 repaintTree 每次重绘按最新 inputLines
    // 同步；marginTop/Bottom -1 使 margin-box 与内容列同高不撑大灰块，同时渲染起点
    // 上移 1 行盖住顶边框、向下溢到底边框——**竖跨整个灰色背景**（用户要求）。
    // bg 与灰块同色，折行/增高时连续
    blueLine = new TextRenderable(ctx, { content: '', wrapMode: 'none', marginLeft: -1, marginTop: -1, marginBottom: -1 });
    blueLine.fg = parseColor(theme.accentBlue);
    blueLine.bg = parseColor(theme.footerBg);
    footerBox.add(blueLine);

    // 内容列：paddingX 1 让输入文字与圆角边框保持 1 列间距（细线让 1 列）；
    // **paddingY 0 + gap 1**（用户要求输入区域高度低：灰块 = 圆角边框 2 + 输入 inputLines
    // + 间距 1 + 模型 1 = inputLines+4；gap 1 让输入文字与模型行之间留 1 行间距——
    // 用户反馈「输入文字和模型那一行太近了」）
    const contentCol = new BoxRenderable(ctx, {
      flexDirection: 'column',
      flexGrow: 1,
      paddingX: 1,
      paddingY: 0,
    });

    // 多行输入框（对标 opencode）：Enter 发送、Shift+Enter 换行、内容自动增高。
    // 不设固定 height，只给 minHeight/maxHeight → yoga 按内容行数自动增高（1-5 行），
    // 超过 5 行后内部滚动（光标始终可见）；多行粘贴保留换行。
    // 自定义 keyBindings 与默认绑定合并：return/kpenter/linefeed → submit（覆盖默认
    // 的 newline），shift+return 等 → newline；其余编辑键（↑↓/Home/End/Ctrl+U 等）不变。
    input = new TextareaRenderable(ctx, {
      // 占位符必须单行内放得下：多行输入框高度预算按 inputLines（内容行数）计算，
      // 占位符若折行会让输入框实际高度超预算、把内容区挤出（见 computeRows 注释）。
      placeholder: t(state.language, 'input.placeholder'), // mount 时初始值；切语言后由 repaintTree 每帧刷新即时生效
      minHeight: 1,
      maxHeight: 5,
      flexGrow: 1,
      textColor: theme.inputText,
      placeholderColor: theme.placeholder,
      backgroundColor: theme.inputBg, // 输入框底色：与灰块同色融合（亮色下用户要求去掉白色背景）
      keyBindings: [
        { name: 'return', action: 'submit' },
        { name: 'kpenter', action: 'submit' },
        { name: 'linefeed', action: 'submit' },
        { name: 'return', shift: true, action: 'newline' },
        { name: 'kpenter', shift: true, action: 'newline' },
        { name: 'linefeed', shift: true, action: 'newline' },
        // 修饰键 + Enter 全部路由到 submit（steer 提交）：默认只有 meta+return 绑定 submit，
        // kitty/modifyOtherKeys 终端里 Ctrl+Enter、Super+Enter 会以独立修饰位到达，
        // 不补绑定就会被 EditBuffer 吞掉（steer 复现不出来的根因之一）
        { name: 'return', meta: true, action: 'submit' },
        { name: 'return', ctrl: true, action: 'submit' },
        { name: 'return', super: true, action: 'submit' },
        { name: 'kpenter', meta: true, action: 'submit' },
        { name: 'kpenter', ctrl: true, action: 'submit' },
        { name: 'kpenter', super: true, action: 'submit' },
        { name: 'linefeed', meta: true, action: 'submit' },
        { name: 'linefeed', ctrl: true, action: 'submit' },
        { name: 'linefeed', super: true, action: 'submit' },
      ],
    });
    contentCol.add(input);

    // 模型行（输入框下方，灰色块内）：模式/模型/级别/均值/输入输出/缓存
    // （无数据段隐藏；超宽按 缓存→输入输出 顺序隐藏；模式前缀 Build 青 / Plan 洋红独立着色，
    // 级别按强度着色）。文件夹与上下文已移出灰块，见下方 metaRow。
    const modelRow = new BoxRenderable(ctx, {
      flexDirection: 'row',
      justifyContent: 'flex-start',
      alignItems: 'center',
      gap: 1,
    });
    // 模式前缀（`Build` / `Plan` + 分隔符 ` ·`）：独立 TextRenderable 按模式着色
    footerMode = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    footerMode.fg = parseColor(theme.footerText);
    modelRow.add(footerMode);
    // 模型文本（模型名 + provider 组名）：`mock demo`（前缀在 footerMode，这里是纯模型名）
    footerModel = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    footerModel.fg = parseColor(theme.footerText);
    modelRow.add(footerModel);
    // 思考级别（` · medium`，按级别强度着色 effortColor；未设置思考级别时为空）
    footerEffort = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    footerEffort.fg = parseColor(theme.footerDim);
    modelRow.add(footerEffort);
    // 会话累计平均速率（`· 167 tok/s`）
    footerAvg = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    footerAvg.fg = parseColor(theme.footerDim);
    modelRow.add(footerAvg);
    // loading + esc 打断提示（`· ⠹ esc interrupt`）：会话进行中显示在速率右侧，
    // spinner 帧随 loadingIndex 推进（repaintTree 刷新）；会话结束隐藏
    footerLoad = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    footerLoad.fg = parseColor(theme.footerDim);
    modelRow.add(footerLoad);
    contentCol.add(modelRow);

    footerBox.add(contentCol);
  }

  // 灰块外底行（输入区下方）：左[文件夹全路径] …… 右[输入/输出 · 缓存 · 上下文用量]，
  // 左右分别与输入区（灰块内容列）对齐。loading 不再占据左侧（已移入模型行速率右侧）。
  if (opts?.withInput) {
    metaRow = new BoxRenderable(ctx, {
      flexDirection: 'row',
      justifyContent: 'flex-start',
      alignItems: 'center',
      gap: 1,
      marginTop: 1,
      // 与灰块内容列左右对齐：根 paddingX(1) + margin 2 = 内容文本起始列(3)；
      // 右侧同理，上下文用量右缘与输入区文本右缘对齐
      marginLeft: 2,
      marginRight: 2,
    });
    metaLeft = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    metaLeft.fg = parseColor(theme.footerDim);
    metaRow.add(metaLeft);
    metaCustom = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    metaCustom.fg = parseColor(theme.footerDim);
    metaCustom.visible = false;
    metaRow.add(metaCustom);
    metaSpacer = new BoxRenderable(ctx, { flexDirection: 'row', flexGrow: 1 });
    metaRow.add(metaSpacer);
    // 输入/输出（`输入 X · 输出 Y`）+ 缓存（`缓存 N%`）：**在上下文用量左侧**——
    // 从模型行移到灰块外底行右侧（dim 色，与上下文同排；无数据各段隐藏）
    footerIO = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    footerIO.fg = parseColor(theme.footerDim);
    metaRow.add(footerIO);
    footerCache = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    footerCache.fg = parseColor(theme.footerDim);
    metaRow.add(footerCache);
    metaCtx = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    metaCtx.fg = parseColor(theme.footerDim);
    metaRow.add(metaCtx);
    footerCost = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    footerCost.fg = parseColor(theme.footerDim);
    metaRow.add(footerCost);
    // 注意：metaRow 挂到 root 尾部（bottomBlock 之后，见 mount 末尾）——
    // 早挂会被渲染到内容区顶部（root 子节点顺序 = 渲染顺序）
    // hero（无对话 / /clear 后回到初始居中态）下整行隐藏——该行的左侧文件夹
    // 与右侧上下文/输入输出都随「对话是否存在」出现，初始态不显示
    metaRow.visible = false;
  }

  // 子节点顺序：内容行（动态）→ 状态栏 → 灰色块（marginTop:auto 钉底）。
  // 状态栏 marginTop:1 —— 与内容区之间留 1 行间距（用户反馈「工具执行之后如果有
  // 执行中、思考中（状态栏 ⠋ 文案），要和工具执行的区域有一点间隔，现在贴在一起了」
  // ——内容不满屏时状态栏紧贴最后一行内容（如工具卡片），加间距后不再紧贴）。
  const status = new TextRenderable(ctx, {
    content: '',
    attributes: createTextAttributes({ dim: true }),
    wrapMode: 'none',
    marginTop: 1,
  });
  root.add(status);

  // Omni 品牌头（hero 模式——未开始对话时居中显示在输入区上方）：品牌名行
  //（◈ Omni，逐字符彩虹渐变）+ tagline 行（dim，i18n）。每行独立 TextRenderable（
  // alignSelf:center 在根列布局中水平居中）；正常模式隐藏不占布局。颜色由 repaintTree
  // 按 bannerHue 逐帧刷新（彩虹流动动画，见 hero 块）。
  const omniTitle = new BoxRenderable(ctx, {
    flexDirection: 'column',
    alignSelf: 'stretch',
    marginBottom: 1,
    visible: false,
  });
  const omniCells: TextRenderable[] = [];
  // 大号字标每行：整行居中、加粗。彩虹渐变在 repaintTree 的 hero 块里按行号错相设置
  //（bannerHue 驱动竖向流动，用户要求动画）。
  for (const l of OMNI_BANNER) {
    const cell = new TextRenderable(ctx, {
      content: l,
      wrapMode: 'none',
      alignSelf: 'center',
      attributes: createTextAttributes({ bold: true }),
    });
    omniTitle.add(cell);
    omniCells.push(cell);
  }
  root.add(omniTitle);

  // 命令联想（输入 / 时）与 @ 提及文件选择共用这个浮层：**独立浮层**——绝对定位 +
  // 输入区同款风格（与输入区同底色 footerBg + 左侧深灰竖线 ▍ + 与输入区同宽，见 repaintTree），
  // 悬停在输入框（灰色块）上方，不占内容流、不挤动对话（用户要求独立界面、非当前对话流）。非模态：
  // 不拦截输入，用户可继续打字（列表按最新文本过滤，无匹配自动隐藏）；↑/↓ 高亮、
  // Tab/Enter 填入、鼠标点击某项填入。位置（top/left）与宽度由 repaintTree 每帧重算。
  const suggestBox = new BoxRenderable(ctx, {
    position: 'absolute',
    zIndex: 9, // 低于 /theme 面板浮层（10），高于内容流
    flexDirection: 'column',
    visible: false,
    // 扁平无边框 + 输入区同底：行内逐行绘制左侧深灰 ▍（同输入区蓝线写法）+ 文本补空格铺满整宽
    backgroundColor: theme.footerBg,
    paddingX: 0,
  });
  root.add(suggestBox);
  const suggestCells: TextRenderable[] = [];
  for (let i = 0; i < 20; i++) {
    const c = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    suggestBox.add(c);
    suggestCells.push(c);
  }

  // 命令面板浮层（/theme alert）：绝对定位居中（top/left 每帧重算），zIndex 高于内容；
  // 独立于会话流——菜单不占内容行、不参与滚动（用户要求「额外显示一个 alert」）。
  // **输入区同款风格**：整体填输入区底色（不透明浮于对话流之上）+ 行内逐行左侧深灰 ▍
  // （同输入区蓝线写法，见 applyPanelRowToCell）；居中但比原来大（panelW 上限 56）。
  const menuOverlay = new BoxRenderable(ctx, {
    position: 'absolute',
    zIndex: 10,
    visible: false,
    flexDirection: 'row',
    backgroundColor: theme.footerBg,
  });
  root.add(menuOverlay);
  // 左侧深灰竖线（同输入区蓝线写法：独立渲染列逐行 ▍，颜色换深灰 suggestBorder）+
  // 内容列（卡片行纯文本，经 applyRowToCell 渲染；行内不拼 chunk，避免宽字符错位）
  const menuBar = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
  menuBar.fg = parseColor(theme.suggestBorder);
  menuBar.bg = parseColor(theme.footerBg);
  menuOverlay.add(menuBar);
  const menuContent = new BoxRenderable(ctx, { flexDirection: 'column' });
  menuOverlay.add(menuContent);
  // 细胞池预分配**充足**行数：窗口滚动后菜单面板行数 = 标题 1 + 窗口（≤12）+
  // 上下提示 ≤2 + 操作提示 1 + 底边 1 ≤ 17；60 行覆盖超高视口（与 cmdPanel 同策略）。
  // 池不足时超出部分不渲染 = 面板「展示不全」（用户实测反馈：/session 面板有提示行
  // 但选项/底边被裁）——快照只断言纯函数行数、从未验证 pool 容量，回归靠这个注释防。
  const menuCells: TextRenderable[] = [];
  for (let i = 0; i < 60; i++) {
    const c = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    menuContent.add(c);
    menuCells.push(c);
  }

  // 命令输出面板浮层（所有 / 命令的独立窗口）：绝对定位居中（top/left 每帧重算），
  // 与 /theme 菜单浮层同级（zIndex 10，二者不同时打开）。细胞池预分配充足行数
  // （可见主体行 ≤ 视口-6，60 行覆盖超高视口；不参与内容流/滚动）。
  // **输入区同款风格**：整体填输入区底色（不透明浮于对话流之上）+ 行内逐行左侧深灰 ▍；
  // 居中但比原来大（panelW 上限 88）。
  const cmdPanelOverlay = new BoxRenderable(ctx, {
    position: 'absolute',
    zIndex: 10,
    visible: false,
    flexDirection: 'row',
    backgroundColor: theme.footerBg,
  });
  root.add(cmdPanelOverlay);
  // 左侧深灰竖线（同菜单浮层/输入区蓝线写法）+ 内容列
  const cmdPanelBar = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
  cmdPanelBar.fg = parseColor(theme.suggestBorder);
  cmdPanelBar.bg = parseColor(theme.footerBg);
  cmdPanelOverlay.add(cmdPanelBar);
  const cmdPanelContent = new BoxRenderable(ctx, { flexDirection: 'column' });
  cmdPanelOverlay.add(cmdPanelContent);
  const cmdPanelCells: TextRenderable[] = [];
  for (let i = 0; i < 60; i++) {
    const c = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    cmdPanelContent.add(c);
    cmdPanelCells.push(c);
  }

  // 右上角 toast 浮层（扁平无边框：图标着色 + 正文 dim，不压内容）。
  // 绝对定位右上角（top=1、右缘=1），短暂显示自动消失；zIndex 最高（11）。
  // 无边框无底色（透出终端底色/内容），只有「图标 + dim 正文」一行。
  const toastBox = new BoxRenderable(ctx, {
    position: 'absolute',
    zIndex: 11,
    flexDirection: 'row',
    gap: 1, // 图标与正文之间 1 列
    visible: false,
  });
  root.add(toastBox);
  const toastIcon = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
  toastBox.add(toastIcon);
  const toastCell = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
  toastBox.add(toastCell);

  // 待发送消息区：灰色块（输入框）正上方——运行中 Enter 提交的消息在此显示
  //（每条一行「N queued · 文本」，对标 Claude Code queued 样式——用户要求），不参与
  // 内容区滚动；回合结束后 interactive 按序消费。行数随 pending 长度变化（最多 4 条 +
  // 超出时「还有 N 条」1 行）。
  // **command 面板同款样式**（用户要求）：输入区同底色 footerBg（与灰色块连成一体，
  // 待发送区紧贴输入区上方）+ 行首左侧深灰竖线 ▍（同联想/命令面板写法，行内逐行渲染）。
  // paddingX 0——竖线贴面板左缘（与灰块圆角边框同列），行内容用「▍ + 空格」自排版。
  queueBox = new BoxRenderable(ctx, {
    flexDirection: 'column',
    paddingX: 0,
    gap: 0,
    visible: false,
    backgroundColor: theme.footerBg,
  });
  for (let i = 0; i < 7; i++) {
    const c = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    queueBox.add(c);
    queueCells.push(c);
  }

  // 任务清单小视图：待发送区上方（todo_write 工具更新 → RunOptions.onTodo 镜像
  // state.todoList → 这里渲染 ✓ 完成 / ▸ 进行中 / · 待办，最多 4 条 + 超出提示）。
  // 空清单隐藏（不占布局）。显示但不点击（todo 状态由模型维护，非用户操作对象）。
  // 与待发送区同款 command 面板背景 + 左侧竖线——两者都紧贴输入区，视觉上是一整块
  // 从灰块向上延伸的连续面板（todo 在上、queue 在下）。
  todoBox = new BoxRenderable(ctx, {
    flexDirection: 'column',
    paddingX: 0,
    gap: 0,
    visible: false,
    backgroundColor: theme.footerBg,
  });
  for (let i = 0; i < 6; i++) {
    const c = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    todoBox.add(c);
    todoCells.push(c);
  }

  // ask_user 提问面板（输入区上方、待发送区上方）：问题 + 选项行 + 自定义输入 + 操作提示。
  // **扁平面板 + 输入区同款底色**（用户要求：像 command 面板一样有背景色——
  // theme.footerBg 填充，无边框；顶部留白 1 行 + 问题 1 + 选项 n + 自定义 1 + 确认 1 + 提示 1；
  // 预算由 askPanelWindow 与 computeRows 共用；长列表为上下滚动提示保留空间）。
  askBox = new BoxRenderable(ctx, {
    flexDirection: 'column',
    paddingX: 1,
    gap: 0,
    visible: false,
    backgroundColor: theme.footerBg,
  });
  for (let i = 0; i < 16; i++) {
    const c = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    askBox.add(c);
    askCells.push(c);
  }

  // 运行中 delegate 面板（ask 之下、todo/queue 之上）：**command 面板同款样式**——
  // footerBg 底 + 行首深灰竖线 ▍（同 queue/todo 面板，视觉上从灰块向上连续延伸）。
  // 每条运行中 delegate 一行：`→ 子代理 · 摘要`（可点击展开明细 + ⏹ 停止）；
  // 空列表隐藏（不占布局）。细胞池预分配充足行数（单条展开明细最多约 12 行 + 标题，
  // 并行最多 3 条 → 池 48 行；超出部分不渲染（池不足时行数预算已收缩内容区）。
  delegateBox = new BoxRenderable(ctx, {
    flexDirection: 'column',
    paddingX: 0,
    gap: 0,
    visible: false,
    backgroundColor: theme.footerBg,
  });
  for (let i = 0; i < 48; i++) {
    const c = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    delegateBox.add(c);
    delegateCells.push(c);
  }

  // 底部固定块：**待发送消息区 + 灰色块** 一起钉在视口底部（marginTop:auto 吸收
  // 自由空间——待发送区永远紧贴输入框上方，不随内容浮动；点击命中区域因此确定）。
  // 空待发送时 queueBox 不可见（不占布局），底部块只剩灰色块，行为与之前一致。
  const bottomBlock = new BoxRenderable(ctx, {
    flexDirection: 'column',
    marginTop: 'auto',
  });
  if (askBox) bottomBlock.add(askBox);
  if (delegateBox) bottomBlock.add(delegateBox);
  if (todoBox) bottomBlock.add(todoBox);
  if (queueBox) bottomBlock.add(queueBox);
  if (footerBox) bottomBlock.add(footerBox);
  root.add(bottomBlock);
  // 灰块外底行（文件夹/上下文）挂 bottomBlock 尾部：紧跟灰块、随底部块一起钉底，
  // 与灰块共用同一宽度轴 → 左/右分别与输入区文本对齐（marginLeft/Right 2），上方隔 1 行。
  if (metaRow) bottomBlock.add(metaRow);

  const tree: TuiTree = {
    root,
    cells: [],
    status,
    omniTitle,
    omniCells,
    bottomBlock,
    footerBox,
    metaRow,
    metaLeft,
    metaCustom,
    metaSpacer,
    metaCtx,
    blueLine,
    input,
    footerModel,
    footerMode,
    footerEffort,
    footerAvg,
    footerLoad,
    footerIO,
    footerCache,
    footerCost,
    queueBox,
    queueCells,
    todoBox,
    todoCells,
    delegateBox,
    delegateCells,
    delegateRowMap: new Map(),
    get delegateRects() {
      return new Map([...this.delegateRowMap].map(([row, action]) => [this.delegateCells[row]!.screenY, action]));
    },
    pendingRowMap: new Map(),
    get pendingRects() {
      return new Map([...this.pendingRowMap].map(([row, idx]) => [this.queueCells[row]!.screenY, idx]));
    },
    cardRects: new Map(),
    thinkingRects: new Map(),
    tokensRects: new Map(),
    fileRects: new Map(),
    approvalRect: null,
    approvalHintY: null,
    askBox,
    askCells,
    askRowMap: new Map(),
    get askRects() {
      return new Map([...this.askRowMap].map(([row, action]) => [this.askCells[row]!.screenY, action]));
    },
    suggestBox,
    suggestCells,
    suggestRect: null,
    suggestRowMap: [],
    menuOverlay,
    menuCells,
    menuBar,
    menuRowMap: [],
    menuRowMapKind: 'none',
    cmdPanelOverlay,
    cmdPanelContent,
    cmdPanelCells,
    cmdPanelBar,
    lastRows: [],
    sel: null,
    toastBox,
    toastIcon,
    toastCell,
  };
  repaintTree(ctx, tree, state, opts);
  return tree;
}

/** 按列宽截断文本（CJK/emoji 代理对安全；超出补省略号——ask/delegate/queue/todo 面板共用） */
function fitAsk(text: string, cols: number): string {
  if (cols <= 0) return '';
  if (visualWidth(text) <= cols) return text;
  if (cols === 1) return '…';
  const n = fitCount(text, cols - 1);
  return text.slice(0, n) + '…';
}

/** 输入区及上延面板宽度：普通模式撑满可用宽；hero 模式取 75%（下限 32）并钳制到可用宽内防窄屏溢出 */
function heroFooterWidth(viewportWidth: number, heroFooter: boolean): number {
  const avail = Math.max(12, viewportWidth - CONTENT_PAD);
  if (!heroFooter) return avail;
  return Math.min(avail, Math.max(32, Math.round(avail * 0.75)));
}

/** 最近一条 applyRowToCell 错误（去重：连续相同错误只记一次，避免长会话刷爆崩溃日志） */
let lastRowError = '';

/**
 * 面板行底色：行自带 footerBg（borderless 父盒底色刷不出来——/session 面板缩成窄条；
 * suggestBox 行内 chunk 自带底是同模式的既有实现，这里是行级等价）。
 * 调用点：menu / cmdpanel / ask / queue / todo / delegate（行文本已按面板宽铺满，
 * 底色随行走，整行实底撑满面板宽）。
 */
function paintPanelCell(cell: TextRenderable, theme: TuiTheme): void {
  (cell as { bg?: unknown }).bg = parseColor(theme.footerBg);
}

/** 文本按显示列右补空格到宽度（面板行铺满用；CJK 感知，超宽不动） */
function padRowToWidth(text: string, w: number): string {
  const v = visualWidth(text);
  return v >= w ? text : text + ' '.repeat(w - v);
}
/**
 * 把一行内容原位应用到复用单元格（chunks 行 → StyledText；普通行 → 文本 + 样式）。
 *
 * 样式必须**无条件**复位：细胞跨帧复用，上一帧可能是蓝色 user 行、下一帧是
 * 无色 answer 行——`fg`/`attributes` 不重置会残留旧颜色（chunk 行复位为主题默认色，
 * 普通行无 fg 时同样回退主题默认色）。
 *
 * 颜色按主题取：亮色模式下内容默认色为深灰（浅底白字不可读），dim 行（思考/meta/
 * 提示行）显式设深灰文字（dim 白字在浅底上同样看不见）；深色模式维持 dim 属性白字。
 */
function applyRowToCell(cell: TextRenderable, row: Row, theme: TuiTheme): void {
  const isLight = isLightTheme(theme);
  if (row.chunks) {
    // 行式 Markdown：按片段构建 StyledText（每片段独立颜色/属性）
    cell.content = new StyledText(
      row.chunks.map((c) => {
        // 亮色模式：dim 且未指定颜色的片段显式设深灰并去掉 dim 属性——
        // dim 属性在浅色终端上按半亮渲染，叠加深灰会发灰发浅（可读性差）；
        // 直接给中深灰纯色更清晰。其余片段照常（带 fg 的按主题映射）。
        const dimNoFg = isLight && c.dim && !c.fg;
        return {
          __isChunk: true as const,
          text: c.text,
          ...(c.fg ? { fg: parseColor(themeColor(c.fg, theme)) } : {}),
          ...(dimNoFg ? { fg: parseColor(theme.contentDim) } : {}),
          ...(c.bg ? { bg: parseColor(c.bg) } : {}),
          attributes:
            (c.bold ? TextAttributes.BOLD : 0) |
            (c.italic ? TextAttributes.ITALIC : 0) |
            (c.dim && !dimNoFg ? TextAttributes.DIM : 0) |
            (c.underline ? TextAttributes.UNDERLINE : 0) |
            (c.strike ? TextAttributes.STRIKETHROUGH : 0),
        };
      })
    );
    (cell as { attributes?: number }).attributes = 0;
    (cell as { fg?: unknown }).fg = parseColor(theme.contentText);
  } else {
    cell.content = row.text;
    // 亮色模式：dim 行（思考/meta/提示）去掉 dim 属性，改显式深灰纯色（理由同上）；
    // 深色模式维持 dim 属性（浅灰效果不变）。
    const style = isLight && row.style.dim && !row.style.fg ? { ...row.style, dim: false } : row.style;
    (cell as { attributes?: number }).attributes = createTextAttributes(style);
    let fg: string | undefined = row.style.fg ? themeColor(row.style.fg, theme) : undefined;
    if (!fg && row.style.dim && isLight) fg = theme.contentDim;
    (cell as { fg?: unknown }).fg = fg ? parseColor(fg) : parseColor(theme.contentText);
  }
}

/**
 * 重绘：更新状态栏，内容行走**细胞池复用**，并画一帧。
 *
 * 关键修复（用户报告「超过 1 屏内容全被清空」的根因）：早期实现每帧
 * remove 全部旧 cells + new TextRenderable——每个 TextRenderable 持有一个
 * 原生 TextBuffer，流式逐字/滚轮/按键触发的反复重建会耗尽原生对象池
 * （实测约 1365 次重绘后 createTextBuffer 抛「Failed to create native
 * renderable」）。异常发生在「旧 cells 已移除、新的还没建完」之间，内容区
 * 就永久清空且每次重试都失败——崩溃日志里 6295 行该错误的实锤。
 *
 * 改为池只增不减：行数增加才新建（一次性原生分配），行数减少只隐藏
 * （visible=false，不销毁、无原生抖动）；行内容原位更新 content/attributes/fg
 * （setter 均为运行时可用，实测 5000 次原位更新零失败）。单行应用失败时
 * 保留旧内容并记崩溃日志，不让整帧挂掉——内容永远不会再被「清空」。
 */
export function repaintTree(ctx: RenderContext, tree: TuiTree, state: TuiState, opts?: { withInput?: boolean }): void {
  const height = (ctx as { height?: number }).height ?? 24;
  const width = (ctx as { width?: number }).width ?? 80;
  // 主题色按最新 themeMode/detectedTheme 重刷：终端主题检测是异步的（OSC 查询可能晚于首帧），
  // 检测完成后 detectedTheme 更新 → 下一帧自动换色（用户消息底色在 buildBody 里同步取主题）
  const theme = themeFor(state);
  // 根背景：亮色白色 / 深色不设置（undefined 恢复透终端底色）；主题切换（/theme 或检测晚到）即时生效
  tree.root.backgroundColor = theme.background ?? undefined;
  if (tree.footerBox) {
    tree.footerBox.backgroundColor = theme.footerBg;
    tree.footerBox.borderColor = theme.footerBg;
  }
  if (tree.input) {
    tree.input.textColor = theme.inputText;
    tree.input.placeholderColor = theme.placeholder;
    // placeholder 文本随语言即时刷新（切语言立刻生效，不等重启——mount 时初始值在 mountTree）
    tree.input.placeholder = state.vimMode && !state.vimInsert
      ? t(state.language, 'input.normalMode')
      : t(state.language, 'input.placeholder');
    tree.input.backgroundColor = theme.inputBg;
  }
  if (tree.footerModel) tree.footerModel.fg = parseColor(theme.footerText);
  // 思考级别按级别取色（强度递进色阶：low 绿→medium 琥珀→high 橙→xhigh 红→max 紫），
  // 未知/自定义级别回退 footerDim；/variants 切换或主题切换时每帧重取即时生效
  if (tree.footerEffort) tree.footerEffort.fg = parseColor(effortColor(state.reasoningEffort, theme));
  // 待发送消息区（输入框上方小视图）行数预算：最多 4 条消息（每条「N queued · 文本」一行）
  // + 超出时「还有 N 条」1 行。由 computeRows / footerTop（联想浮层）共用——预算同步收缩，
  // 灰色块永远完整可见。
  const pendingCount = state.pending.length;
  const padCarrier = opts?.withInput ? abovePadCarrier(state) : null;
  const pendingVisibleMsgs = Math.min(4, pendingCount);
  const pendingRows = pendingCount > 0 ? pendingVisibleMsgs + (pendingCount > 4 ? 1 : 0) + (padCarrier === 'queue' ? 1 : 0) : 0;
  // 任务清单小视图（待发送区上方）行数预算：最多 4 条 + 超出时「还有 N 项」1 行（空清单 0 行）+
  // 呼吸位归属时 1 行顶部空行。
  const todoCount = state.todoList.length;
  const todoRows = todoCount > 0 ? Math.min(4, todoCount) + (todoCount > 4 ? 1 : 0) + (padCarrier === 'todo' ? 1 : 0) : 0;
  // 运行中 delegate 面板（输入区上方、ask 之下）：折叠 1 行/条，展开加明细（delegatePanelRows 纯函数，
  // 与 computeRows/hero 预算同源——delegateBox 实际渲染行数 = 该值，见下方 delegateBox 渲染段）。
  const delegateRows = opts?.withInput ? delegatePanelRows(state) : 0;
  // 灰色块顶部（0-based 屏幕行）。联想/菜单/命令面板浮层共用：
  // 浮层底边钳制在此行上方——永不遮住输入区。inputLines 刷新后（下方 if 块内）重新赋值。
  let footerTop = (height ?? 24) - 7 - pendingRows - todoRows - delegateRows - 1;
  // 状态栏：dark 保持 dim 白字（原样）；light 去掉 dim 属性 + 显式深灰文字
  //（浅底上 dim 白字看不见，dim+深灰又会半亮发浅）
  (tree.status as { attributes?: number }).attributes = createTextAttributes(isLightTheme(theme) ? {} : { dim: true });
  tree.status.fg = parseColor(isLightTheme(theme) ? theme.contentDim : '#ffffff');
  // 实时同步输入框高度预算：多行输入框随内容自动增高（1-5 行），每次重绘
  // 按「逻辑行数 + 长行折行」估算当前可见行数（lineCount 不含折行，见
  // estimateInputLines 注释），computeRows 据此收缩内容区——灰色块永远完整可见。
  // 输入框实际宽度 = 视口 - 根内边距(2) - 蓝色细线(1) - 内容列左右 padding(2)
  if (tree.input) {
    const inner = Math.max(1, (width ?? 80) - CONTENT_PAD - 3);
    state.inputLines = Math.min(5, Math.max(1, estimateInputLines(tree.input.plainText, inner)));
  }

  // —— hero 模式（未开始对话，state.lines 为空）——
  // 底部输入区**垂直居中**（不再是钉在视口底部），输入区上方显示
  // 品牌头（Omni 单词标志 + tagline，彩虹色流动动画，bannerHue 驱动）。
  // 实现：根 justifyContent 改为 center、底部固定块去掉 marginTop:auto
  // （否则 auto 边距吸收全部自由空间、justifyContent 失效），横幅显示、状态栏隐藏
  // （「模型 X · 就绪」在居中 hero 布局下是冗余的——模型已在灰块内模型行展示）。
  // 菜单/命令输出面板打开时**保持 hero**（浮层按 heroOffset 钳制到居中灰块上缘，
  // 像联想下拉一样是输入区的上延——用户要求打开面板不得把输入区拉到底部）；
  // ask 打开时仍退出 hero（ask 面板是 bottomBlock 内的流式节点，按底部钉住布局渲染）；
  // 首条消息进入（lines 非空）后逐帧自动恢复到底部钉住布局。
  const hero =
    !!opts?.withInput &&
    state.lines.length === 0 &&
    !state.ask;
  let heroOffset = 0; // hero 模式下灰色块相对「底部钉住」位置上移的行数（浮层/命中区按此换算）
  if (hero && tree.omniTitle && tree.bottomBlock) {
    // 居中组（自上而下）：状态栏 marginTop(1)——hero 隐藏「就绪」后空文本高 0 但
    // margin 仍占 1 行（visible=false 不摘除布局节点，探针实测）+ 大号字标
    //（OMNI_BANNER = HERO_LINES 行）+ 间距(1) + 底部固定块[灰色块 inputLines+4 +
    // 任务清单 todoRows + 待发送区 pendingRows + ask 面板]。灰块外底行（metaRow，
    // margin 1 + 行 1）hero 下整行隐藏：visible=false 摘除内容行但 marginTop:1
    // 残留占 1 行（探针实测），故组高只计 margin 1 行——按全 2 行预算会让居中偏上。
    const inputLines = Math.max(1, state.inputLines);
    const askRows = state.ask ? state.ask.options.length + 5 : 0;
    const statusExtra = state.shortcutPrefix ? 1 : 0; // Ctrl+X 前缀激活时显示状态栏提示，多占 1 行
    const groupH = 1 + statusExtra + HERO_LINES + 1 + todoRows + pendingRows + delegateRows + askRows + (inputLines + 4) + 1;
    // 居中偏移 = 内容盒（视口 - 根 paddingY 2）剩余空间的一半，**round 而非 floor**：
    // yoga 对半行居中做四舍五入（floor 会在奇数剩余时把灰块算低 1 行 → 联想浮层
    // 与输入区之间漏出 1 行缝隙；40 例宽高矩阵探针实测，见 scripts/probe-tmp/dbg-hero-formula.ts）
    const groupTop = Math.max(1, 1 + Math.round(((height ?? 24) - 2 - groupH) / 2));
    // 灰色块顶 = 组顶 + 状态栏 margin(1) + 状态栏内容(statusExtra) + 字标(HERO_LINES) + 间距(1)；底部钉住时的灰块顶 = height - 7 - pendingRows - todoRows - delegateRows - inputLines
    const grayTopCentered = groupTop + 1 + statusExtra + HERO_LINES + 1;
    const grayTopBottom = (height ?? 24) - 7 - pendingRows - todoRows - delegateRows - inputLines;
    // 高点阵在矮窗口中可能把输入区推到原钉底位置下方，必须保留负偏移。
    // 截成 0 会让联想/菜单浮层比真实输入区高一行。
    heroOffset = grayTopBottom - grayTopCentered;
    tree.root.justifyContent = 'center';
    tree.bottomBlock.marginTop = 0; // 去掉 auto：让根 justifyContent 平分上下空间
    tree.omniTitle.visible = true;
    // 点击后缓出旋转一圈，结束回到精确静止帧。
    const elapsed = Date.now() - state.markSpinStartedAt;
    const spinning = state.markSpinStartedAt > 0 && elapsed < OMNI_MARK_SPIN_MS;
    const t = spinning ? Math.max(0, elapsed / OMNI_MARK_SPIN_MS) : 0;
    const frame = omniMarkFrame(spinning ? 1 - Math.pow(1 - t, 3) : 0, state.markSpinAxis);
    for (let i = 0; i < tree.omniCells.length; i++) {
      tree.omniCells[i]!.content = frame[i]!;
      tree.omniCells[i]!.fg = parseColor(theme.markText);
    }
    (tree.status as { visible?: boolean }).visible = state.shortcutPrefix; // hero 下隐藏「就绪」，仅 Ctrl+X 前缀激活时显示快捷键提示
    // 无对话（hero）时输入区宽度：用户要求可用宽的 0.75（不到满宽、留两侧白），窄屏钳制到可用宽内。
    if (tree.footerBox) {
      const footerW = heroFooterWidth(width ?? 80, true);
      tree.footerBox.alignSelf = 'center';
      tree.footerBox.width = footerW;
      if (tree.delegateBox) {
        tree.delegateBox.alignSelf = 'center';
        tree.delegateBox.width = footerW;
      }
      if (tree.todoBox) {
        tree.todoBox.alignSelf = 'center';
        tree.todoBox.width = footerW;
      }
      if (tree.queueBox) {
        tree.queueBox.alignSelf = 'center';
        tree.queueBox.width = footerW;
      }
    }
    footerTop -= heroOffset; // 浮层/菜单/命令面板/ask 全部按居中后的灰块顶钳制
  } else {
    if (tree.omniTitle) tree.omniTitle.visible = false;
    if (tree.bottomBlock) tree.bottomBlock.marginTop = 'auto';
    tree.root.justifyContent = 'flex-start';
    // 恢复输入区域为整行宽 + 左对齐（normal 模式）——与 hero 版本互斥（清掉显式 width）
    if (tree.footerBox) {
      tree.footerBox.alignSelf = 'stretch';
      tree.footerBox.width = 'auto';
    }
    if (tree.delegateBox) {
      tree.delegateBox.alignSelf = 'stretch';
      tree.delegateBox.width = 'auto';
    }
    if (tree.todoBox) {
      tree.todoBox.alignSelf = 'stretch';
      tree.todoBox.width = 'auto';
    }
    if (tree.queueBox) {
      tree.queueBox.alignSelf = 'stretch';
      tree.queueBox.width = 'auto';
    }
  }
  // 蓝色细线：按最新 inputLines 同步——内容 = 圆角边框 2 + 内部（输入 + 间距 1 + 模型）
  // = inputLines + 4 行；显式 height 钉到 inputLines + 4，marginTop/Bottom -1 使
  // **margin-box = inputLines + 2 与内容列同高（不撑大灰层）**，渲染起点上移 1 行
  // 盖住顶边框行、向下溢到底边框行——**竖跨整个灰色背景含上下圆角边框行**（用户要求）。
  // 颜色按主题（fg 蓝 / bg 与灰块同色）
  if (tree.blueLine) {
    tree.blueLine.height = Math.max(1, state.inputLines) + 4;
    tree.blueLine.content = Array(Math.max(1, state.inputLines) + 4).fill(ACCENT_BAR).join('\n');
    tree.blueLine.fg = parseColor(theme.accentBlue);
    tree.blueLine.bg = parseColor(theme.footerBg);
  }
  // 命令联想列表（非模态）：paint 时按输入框**最新**文本刷新——联想不拦截输入，
  // 用户可继续打字（列表按新前缀过滤，无匹配自动隐藏）；↑/↓ 高亮、Tab 填入、
  // Enter 直接执行高亮命令、Esc 关闭、鼠标点击某项填入（见 interactive.ts 与
  // startTui 的鼠标 handler）。必须在下方联想浮层渲染块之前刷新（它读 state.cmdSuggest；
  // 联想是独立浮层，不参与内容区预算）。
  if (tree.input && opts?.withInput) {
    state.inputText = tree.input.plainText;
    // 面板是圆角方框（内部行 + 上下边框 2）：底部边框距灰色块 ≥1 行、顶部 ≥1 行
    // → 最大内部行数 ≤ footerTop - 3（footerTop = 视口 - 根底内边距(1) - 任务清单(todoRows) - 待发送区(pendingRows) - delegate 面板(delegateRows) - 灰色块(inputLines+4，含圆角边框)）
    footerTop = (height ?? 24) - 7 - pendingRows - todoRows - delegateRows - state.inputLines - heroOffset; // 灰色块顶部（0-based 屏幕行）；hero 居中模式再减 heroOffset
    // 模态浮层（菜单/命令面板/输出面板/提问/审批）打开时不显示联想或提及浮层，避免叠层错乱
    const modalBlocking = !!(state.menu || state.palette || state.cmdPanel || state.ask || state.approval);
    if (!modalBlocking && state.inputText.startsWith('/')) {
      // 用户按 Esc 关闭过联想且文本未变 → 保持隐藏（否则 repaintTree 每次
      // 按 inputText 重新生成列表，Esc 就失效了——review 抓到的 bug）
      if (state.cmdSuggestDismissedText === state.inputText) {
        state.cmdSuggest = null;
      } else {
        if (state.cmdSuggestDismissedText !== null) state.cmdSuggestDismissedText = null; // 文本已变 → 恢复联想
        const query = state.inputText.slice(1);
        const names = commandSuggestions(query).map((c) => c.name);
        // 不再截断 items（↑/↓ 可滚动到全部）：窗口 + 提示行在渲染层按 top/window 计算
        const cur = state.cmdSuggest;
        let next: CmdSuggestion | null;
        // 命中集合未变（如 /t → /th 都只剩 theme）→ 保留高亮/滚动位置；变了才重置
        if (cur && cur.items.length === names.length && cur.items.every((n, i) => n === names[i])) {
          cur.query = query;
          next = cur;
        } else {
          next = { query, items: names, top: 0, selected: 0, window: 0 };
        }
        if (next.items.length === 0) next = null; // 无匹配自动隐藏（互不影响输入）
        state.cmdSuggest = next;
      }
      state.mention = null; // / 命令文本不显示 @ 提及
    } else {
      state.cmdSuggest = null;
      // @ 提及：OpenTUI cursorOffset 为显示列偏移（CJK/emoji=2），先换算成 UTF-16 下标再检测
      const rawCursor =
        typeof (tree.input as unknown as { cursorOffset?: unknown }).cursorOffset === 'number'
          ? (tree.input as unknown as { cursorOffset: number }).cursorOffset
          : -1;
      const cursor = rawCursor >= 0 ? displayOffsetToCharIndex(state.inputText, rawCursor) : state.inputText.length;
      const m = modalBlocking ? null : detectMention(state.inputText, cursor);
      if (m) {
        const key = `${m.atIndex}:${m.query}`;
        if (state.mentionDismissedKey === key) {
          state.mention = null; // Esc 关闭过且文本未变 → 保持隐藏
        } else {
          if (state.mentionDismissedKey !== null) state.mentionDismissedKey = null; // 文本已变 → 恢复提及
          const items = listMentionCandidates(state.cwd, m.query);
          // 不再截断 items（↑/↓ 可滚动到全部）：窗口 + 提示行在渲染层按 top/window 计算
          const cur = state.mention;
          let next: MentionSuggestion | null;
          // 同一 @ 位置且命中集合未变（如 @s → @sr 都只剩 src/）→ 保留高亮/滚动位置
          if (cur && cur.atIndex === m.atIndex && cur.items.length === items.length && cur.items.every((p, i) => p === items[i])) {
            cur.query = m.query;
            next = cur;
          } else {
            next = { query: m.query, atIndex: m.atIndex, items, top: 0, selected: 0, window: 0 };
          }
          if (next.items.length === 0) next = null; // 无候选自动隐藏（互不影响输入）
          state.mention = next;
        }
      } else {
        state.mention = null;
        if (!modalBlocking) state.mentionDismissedKey = null; // 提及结束（文本变化）→ 清空 Esc 记录
      }
    }
  }
  // 灰块外底行：左[文件夹全路径] …… 右[输入/输出 · 缓存 · 上下文用量]（左右与输入区对齐）
  // 左侧：全路径、无图标（loading 已移入模型行速率右侧，回答中也保持显示）；窄屏放不下
  // 全路径时退化为当前文件夹名（basename），再放不下头部截断。
  // 右侧：输入/输出 · 缓存（从模型行移入，dim 色）+ 上下文用量（迷你条 + 用量）。
  // 注意：宽度按本地字符串计算——TextRenderable.content 读回的不是 string。
  // hero（无对话 / /clear 后回到初始居中态）下整行隐藏（mount 已初始 visible=false，
  // 这里每帧按是否有对话刷新；有对话后恢复显示）。
  if (tree.metaRow) tree.metaRow.visible = state.lines.length > 0;
  const loadingNow = state.loading && state.loadingIndex >= 0;
  const en = state.language === 'en';
  const lastPrompt = state.lastPromptTokens || 0;
  const contextLimit = state.contextLimit || 0;
  const ctxUsage = formatContextUsage(lastPrompt, contextLimit);
  const ctxText = ctxUsage ? `${formatMiniBar(contextPercent(lastPrompt, contextLimit))} ${ctxUsage}` : '';
  const folderFull = `${state.cwd}${state.gitBranch ? ` (${state.gitBranch})` : ''}`;
  // 右侧段文本（空串 = 隐藏）：输入/输出 / 缓存（无缓存数据不显示）
  const hasIO = state.tokens.prompt > 0 || state.tokens.completion > 0;
  const ioText = hasIO
    ? (en
      ? `In ${formatCompact(state.tokens.prompt)} · Out ${formatCompact(state.tokens.completion)}`
      : `输入 ${formatCompact(state.tokens.prompt)} · 输出 ${formatCompact(state.tokens.completion)}`)
    : '';
  const cachePct = state.tokens.prompt > 0 ? Math.min(100, Math.round((state.stats.cached / state.tokens.prompt) * 100)) : 0;
  const cacheText = state.stats.cached > 0 ? (en ? `Cache ${cachePct}%` : `缓存 ${cachePct}%`) : '';
  // 会话累计成本（loop estimator 随 usage 附带；缺失/≤0 不显示）
  const costVal = state.tokens.costUsd ?? 0;
  const costText = costVal > 0 ? formatCostUsd(costVal) : '';
  // 宽度预算：左侧可用 = 行宽 - 根边距(2) - 行 margin(4) - 右侧段；文件夹最小 8 列，
  // 仍溢出时保 token 段（输入/输出最后折），其余按 缓存→上下文→成本 顺序隐藏。
  // 段间 · 以前缀形式附在后一段内容里（无缓存时 Out 与上下文之间不断开，也不留悬空分隔符），
  // 宽度按段文本计，分隔符 riding 在每段 +1 的间隙 allowance 内（flex gap 实际已留出 1 列）。
  const wCtx = ctxText ? visualWidth(ctxText) : 0;
  const wIO = visualWidth(ioText);
  const wCache = visualWidth(cacheText);
  const wCost = visualWidth(costText);
  let showIO = ioText !== '';
  let showCache = cacheText !== '';
  let showCtx = ctxText !== '';
  let showCost = costText !== '';
  // 右侧总宽：逐段计入文本宽 + 后续段的 `'· '` 前缀(2)与 flex gap(1)，外加左侧间距(1)
  const calcRightW = (): number => {
    let w = 0;
    let count = 0;
    const add = (segW: number): void => {
      w += segW + (count > 0 ? 3 : 0);
      count++;
    };
    if (showIO) add(wIO);
    if (showCache) add(wCache);
    if (showCtx) add(wCtx);
    if (showCost) add(wCost);
    return count > 0 ? w + 1 : 0;
  };
  const minLeft = Math.min(8, Math.max(4, visualWidth(folderFull)));
  let rightW = calcRightW();
  while ((showCache || showCtx || showCost || showIO) && (width ?? 80) - 6 - rightW < minLeft) {
    if (showCache) showCache = false;
    else if (showCtx) showCtx = false;
    else if (showCost) showCost = false;
    else showIO = false;
    rightW = calcRightW();
  }
  const leftAvail = Math.max(minLeft, (width ?? 80) - 6 - rightW);
  // 窄屏退化（用户要求）：全路径放不下时只显示当前文件夹名（basename + 分支）——
  // 头部截断的 `…/a/b/cd` 信息量低；basename 也放不下再头部截断
  const folderName = state.cwd.split('/').filter(Boolean).pop() ?? state.cwd;
  const folderBase = `${folderName}${state.gitBranch ? ` (${state.gitBranch})` : ''}`;
  const leftText =
    visualWidth(folderFull) <= leftAvail ? folderFull
    : visualWidth(folderBase) <= leftAvail ? folderBase
    : truncatePathHead(folderBase, leftAvail);
  if (tree.metaLeft) {
    tree.metaLeft.content = leftText;
    tree.metaLeft.fg = parseColor(theme.footerDim);
  }
  if (tree.footerIO) {
    tree.footerIO.content = ioText;
    tree.footerIO.fg = parseColor(theme.footerDim);
    tree.footerIO.visible = showIO;
  }
  if (tree.footerCache) {
    // 缓存段：左侧有可见段时加 · 前缀（IO 隐藏时不留悬空分隔符）；隐藏时内容清空
    tree.footerCache.content = showCache ? (showIO ? '· ' : '') + cacheText : '';
    tree.footerCache.fg = parseColor(theme.footerDim);
    tree.footerCache.visible = showCache;
  }
  if (tree.metaCtx) {
    // 上下文段：左侧有可见段时加 · 前缀（无缓存时 Out 与上下文之间不断开）；隐藏时内容清空
    tree.metaCtx.content = showCtx ? ((showIO || showCache ? '· ' : '') + ctxText) : '';
    tree.metaCtx.visible = showCtx;
    if (ctxText !== '') {
      const pct = contextPercent(lastPrompt, contextLimit);
      const light = isLightTheme(theme);
      let color = theme.footerDim;
      if (pct >= 90) color = light ? '#dc2626' : '#f87171';
      else if (pct >= 70) color = light ? '#d97706' : '#fbbf24';
      tree.metaCtx.fg = parseColor(color);
    }
  }
  if (tree.footerCost) {
    // 成本段（最右侧）：左侧有可见段时加 · 前缀；无估算/超宽折叠时隐藏
    tree.footerCost.content = showCost ? ((showIO || showCache || showCtx ? '· ' : '') + costText) : '';
    tree.footerCost.fg = parseColor(theme.footerDim);
    tree.footerCost.visible = showCost;
  }
  // 模型行（输入框下方，灰色块内）：模式/模型/级别/均值 + loading/esc 打断提示
  //（会话进行中显示在速率右侧，`· ⠹ esc interrupt`——`·` 分隔符仅 loading 时显示）
  const modeText = `${t(state.language, state.planMode ? 'footer.mode.plan' : 'footer.mode.build')} ·`;
  const modelText = `${state.model}${state.provider ? ` ${state.provider}` : ''}`;
  const effortText = state.reasoningEffort ? tf(state.language, 'footer.effort', { effort: state.reasoningEffort }) : '';
  if (tree.footerModel && tree.footerMode) {
    // Build 跟横幅一起循环变色（bannerHue 驱动）；Plan 用静态主题色（用户要求：只有 Build 渐变）
    tree.footerMode.content = modeText;
    tree.footerMode.fg = parseColor(
      state.planMode ? theme.modePlan : modeCycleColor(state.bannerHue, false, isLightTheme(theme))
    );
    tree.footerModel.content = modelText;
  }
  if (tree.footerEffort) {
    tree.footerEffort.content = effortText;
    tree.footerEffort.visible = effortText !== ''; // 空级别不占位（免得模型名后多出双空格 gap）
  }
  // 均值段文本（空串 = 隐藏）
  const avg = sessionAvgRate(state.stats, state.tokens, state.liveTokens > 0 || state.liveGenMs > 0
    ? { streamTokens: state.liveTokens, liveGenMs: state.liveGenMs }
    : null);
  const avgText = avg > 0 ? `· ${state.liveTokens > 0 && state.liveGenMs >= 300 ? '~' : ''}${avg} tok/s` : '';
  // 可配置底部状态行（`tui.statusLine`）：自定义有序段渲染；未配置时走上面的固定布局。
  if (tree.metaRow) {
    if (state.statusLine !== null) {
      const custom = buildCustomStatusLine(
        state.statusLine,
        {
          directory: folderFull,
          directoryShort: folderBase,
          io: ioText,
          cache: cacheText,
          context: ctxText,
          cost: costText,
          model: modelText,
          effort: state.reasoningEffort ?? '',
          mode: state.planMode ? 'Plan' : 'Build',
          rate: avg > 0 ? `${avg} tok/s` : '',
        },
        (width ?? 80) - 8
      );
      if (tree.metaCustom) {
        tree.metaCustom.content = custom;
        tree.metaCustom.fg = parseColor(theme.footerDim);
        tree.metaCustom.visible = custom !== '';
      }
      for (const node of [tree.metaLeft, tree.footerIO, tree.footerCache, tree.metaCtx, tree.footerCost]) {
        if (node) {
          node.visible = false;
          node.content = '';
        }
      }
      if (custom === '') tree.metaRow.visible = false;
    } else if (tree.metaCustom) {
      tree.metaCustom.visible = false;
      tree.metaCustom.content = '';
    }
  }
  // loading 段：`· ⠹ esc interrupt`（spinner 帧 accentBlue，其余 dim；整段仅会话进行中显示）
  const loadHint = t(state.language, 'footer.escInterrupt');
  const loadSpinner = SPINNER_FRAMES[Math.max(0, state.loadingIndex) % SPINNER_FRAMES.length];
  const loadText = `· ${loadSpinner} ${loadHint}`;
  // 宽度预算：灰块内容列可用 ≈ 视口 - 根内边距(2) - 蓝线(1) - 内容列 padding(2) - 余量(1)；
  // 模型恒保留，超宽时按 均值→loading 顺序从右向左逐个隐藏
  const avail = Math.max(20, (width ?? 80) - 6);
  const wBase = visualWidth(modeText) + visualWidth(modelText) + visualWidth(effortText) + 3;
  const wAvg = visualWidth(avgText);
  const wLoad = visualWidth(loadText);
  let showAvg = avgText !== '';
  let showLoad = loadingNow;
  while ((showAvg || showLoad) && wBase + (showAvg ? wAvg + 1 : 0) + (showLoad ? wLoad + 1 : 0) > avail) {
    if (showAvg) showAvg = false;
    else showLoad = false;
  }
  if (tree.footerAvg) {
    tree.footerAvg.content = avgText;
    tree.footerAvg.fg = parseColor(theme.footerDim);
    tree.footerAvg.visible = showAvg;
  }
  if (tree.footerLoad) {
    if (showLoad) {
      try {
        tree.footerLoad.content = new StyledText([
          { __isChunk: true as const, text: '· ', fg: parseColor(theme.footerDim), attributes: 0 },
          { __isChunk: true as const, text: loadSpinner, fg: parseColor(theme.accentBlue), attributes: 0 },
          { __isChunk: true as const, text: ` ${loadHint}`, fg: parseColor(theme.footerDim), attributes: 0 },
        ]);
      } catch (e) {
        logCrash('footer-load', e);
      }
      tree.footerLoad.visible = true;
    } else {
      tree.footerLoad.content = '';
      tree.footerLoad.visible = false;
    }
  }
  // 待发送消息区（输入框上方小视图）：每条一行「N queued · 文本」（对标 Claude Code
  // queued 样式——用户要求；queue=排队/steer=打断，i18n pending.item/pending.steerItem），
  // 选中行 `›` 前缀高亮。空列表隐藏（不占布局）；行数预算 = pendingRows（computeRows/
  // footerTop 同步减）。可点击：消息行 y → pending 下标存 pendingRects（点击**直接编辑**，
  // 见 startTui）——消息行位于灰色块正上方（todoRows 之下）。
  if (tree.queueBox) {
    tree.queueBox.visible = pendingCount > 0;
    // 主题切换（/theme）每帧跟随（与灰块/联想浮层同底）
    tree.queueBox.backgroundColor = theme.footerBg;
    tree.pendingRowMap.clear();
    let idx = 0;
    if (pendingCount > 0) {
      const lang = state.language;
      // 行铺满输入区宽（同 ask 面板口径；hero 0.75 居中对齐，窄屏钳制）：短文本右补空格块自带底
      const stripW = heroFooterWidth(width ?? 80, hero && !!tree.footerBox);
      const padChunk = (used: number) => {
        const n = Math.max(0, stripW - used);
        return { __isChunk: true as const, text: ' '.repeat(n), bg: parseColor(theme.footerBg), attributes: 0 };
      };
      // command 面板同款左侧深灰竖线 ▍（同联想/命令面板 barChunk：bg 与面板同色）
      const barChunk = { __isChunk: true as const, text: ACCENT_BAR, fg: parseColor(theme.suggestBorder), bg: parseColor(theme.footerBg), attributes: 0 };
      // 顶部呼吸位（本面板为归属时）：1 空行（竖线贯通、面板底色），与对话内容不断档
      if (padCarrier === 'queue') {
        const padCell = tree.queueCells[idx++]!;
        padCell.visible = true;
        try {
          padCell.content = new StyledText([barChunk, padChunk(1)]);
          paintPanelCell(padCell, theme);
        } catch (e) {
          logCrash('pending-pad', e);
        }
      }
      for (let i = 0; i < pendingVisibleMsgs; i++) {
        const m = state.pending[i]!;
        const t = m.text.replace(/\s+/g, ' ').trim();
        const selected = i === state.pendingSelected;
        const label = tf(lang, m.mode === 'steer' ? 'pending.steerItem' : 'pending.item', { n: i + 1 });
        const mid = ` ${selected ? '›' : ' '} ${label}`;
        const bodyBudget = Math.max(4, stripW - 1 - visualWidth(mid) - 3);
        const body = fitAsk(t, bodyBudget);
        const rowIdx = idx++;
        const cell = tree.queueCells[rowIdx]!;
        cell.visible = true;
        if (opts?.withInput) tree.pendingRowMap.set(rowIdx, i);
        const lineFg = parseColor(selected ? theme.accentBlue : theme.footerText);
        try {
          // 行 = 竖线 ▍ + 1 空格 + 选中标记/序号 + 文本（透明处露出面板 footerBg 底；
          // 文本起始与输入区文字同列——灰块内是 蓝线1 + padding 1）
          const tail = ` · ${body}`;
          cell.content = new StyledText([
            barChunk,
            { __isChunk: true as const, text: mid, fg: lineFg, attributes: TextAttributes.BOLD },
            { __isChunk: true as const, text: tail, fg: lineFg, attributes: selected ? TextAttributes.BOLD : 0 },
            padChunk(1 + visualWidth(mid) + visualWidth(tail)),
          ]);
          paintPanelCell(cell, theme);
        } catch (e) {
          logCrash('pending-row', e);
        }
      }
      if (pendingCount > 4) {
        const c2 = tree.queueCells[idx++]!;
        c2.visible = true;
        const moreText = ` ${fitAsk(tf(state.language, 'pending.more', { n: pendingCount - 4 }), Math.max(4, stripW - 2))}`;
        c2.content = new StyledText([
          barChunk,
          { __isChunk: true as const, text: moreText, fg: parseColor(theme.footerDim), attributes: TextAttributes.DIM },
          padChunk(1 + visualWidth(moreText)),
        ]);
        paintPanelCell(c2, theme);
      }
    }
    // 未用的池细胞必须隐藏——否则仍占布局行（7 个细胞占 7 行而非 5 行），
    // 总高度超出视口后 yoga 压缩灰色块/待发送区，出现行重叠与内容被裁（探针实测）
    for (; idx < tree.queueCells.length; idx++) {
      tree.queueCells[idx]!.content = '';
      tree.queueCells[idx]!.visible = false;
    }
  }
  // 运行中 delegate 面板（输入区上方 command 样式面板）：每条 delegate 一行
  // `→ 子代理 · 摘要`（点击展开/收起）；展开态在其下显示明细（💭 思考 / → 工具 /
  // ✓·✗ 结果，最多 10 条 + 省略提示）与 `⏹ 停止`（运行中）/`⏹ 已停止`（已停止）。
  // 细胞池按需惰性增长（只增不减，不销毁重建），彻底消除 >48 行崩溃。
  // 命中区经 delegateRowMap 记录相对行，访问 delegateRects 时实时取已布局细胞的 screenY。
  if (tree.delegateBox) {
    tree.delegateBox.visible = state.delegateRuns.length > 0;
    tree.delegateBox.backgroundColor = theme.footerBg; // 主题切换每帧跟随
    tree.delegateRowMap.clear();
    let idx = 0;
    const getDelegateCell = (i: number): TextRenderable => {
      while (tree.delegateCells.length <= i) {
        const c = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
        tree.delegateBox!.add(c);
        tree.delegateCells.push(c);
      }
      return tree.delegateCells[i]!;
    };
    const panelW = heroFooterWidth(width ?? 80, hero && !!tree.footerBox);
    const barChunk = { __isChunk: true as const, text: ACCENT_BAR, fg: parseColor(theme.suggestBorder), bg: parseColor(theme.footerBg), attributes: 0 };
    // 行铺满面板宽：短文本右补空格块自带底（同 queue/todo 口径）
    const dgPad = (used: number) => {
      const n = Math.max(0, panelW - used);
      return { __isChunk: true as const, text: ' '.repeat(n), bg: parseColor(theme.footerBg), attributes: 0 };
    };
    // 顶部呼吸位（本面板为归属时）：1 空行（竖线贯通、面板底色），与对话内容不断档
    if (padCarrier === 'delegate') {
      const padCell = getDelegateCell(idx++);
      padCell.visible = true;
      try {
        padCell.content = new StyledText([barChunk, dgPad(1)]);
        paintPanelCell(padCell, theme);
      } catch (e) {
        logCrash('delegate-pad', e);
      }
    }
    for (let ri = 0; ri < state.delegateRuns.length; ri++) {
      const run = state.delegateRuns[ri]!;
      const titleRow = idx++;
      const cell = getDelegateCell(titleRow);
      cell.visible = true;
      if (opts?.withInput) tree.delegateRowMap.set(titleRow, { run: ri, kind: 'toggle' });
      const statusFg = run.stopped ? theme.diffRem : run.stopRequested ? theme.footerDim : theme.accentBlue;
      const mark = run.expanded ? '▾' : '▸';
      try {
        const statusMax = Math.max(6, Math.floor((panelW - 4) / 2));
        const titleTail = ` · ${fitAsk(run.status, statusMax)}`;
        const titleBudget = Math.max(4, panelW - 1 - 3 - visualWidth(titleTail));
        const titleBody = fitAsk(run.title, titleBudget);
        const titleMid = ` ${mark} ${titleBody}`;
        cell.content = new StyledText([
          barChunk,
          { __isChunk: true as const, text: titleMid, fg: parseColor(theme.footerText), attributes: TextAttributes.BOLD },
          { __isChunk: true as const, text: titleTail, fg: parseColor(statusFg), attributes: run.stopRequested ? 0 : TextAttributes.BOLD },
          dgPad(1 + visualWidth(titleMid) + visualWidth(titleTail)),
        ]);
        paintPanelCell(cell, theme);
      } catch (e) {
        logCrash('delegate-title', e);
      }
      // 展开明细（与 delegatePanelRows 预算严格一致：明细 ≤10 条 + 省略 1 + 停止/状态 1）
      if (run.expanded) {
        const shown = Math.min(10, run.items.length);
        const itemBudget = Math.max(6, panelW - 4);
        for (let i = run.items.length - shown; i < run.items.length; i++) {
          const it = run.items[i]!;
          const c2 = getDelegateCell(idx++);
          c2.visible = true;
          try {
            if (it.kind === 'think') {
              const text = fitAsk(`💭 ${inlineMathToText(it.text)}`, itemBudget);
              const body = `  ${text}`;
              c2.content = new StyledText([
                barChunk,
                { __isChunk: true as const, text: body, fg: parseColor(theme.footerDim), attributes: 0 },
                dgPad(1 + visualWidth(body)),
              ]);
            } else if (it.kind === 'tool') {
              const text = fitAsk(`→ ${it.text}`, itemBudget);
              const body = `  ${text}`;
              c2.content = new StyledText([
                barChunk,
                { __isChunk: true as const, text: body, fg: parseColor(theme.footerText), attributes: TextAttributes.BOLD },
                dgPad(1 + visualWidth(body)),
              ]);
            } else {
              const ok = it.ok !== false;
              const text = fitAsk(`${ok ? '✓' : '✗'} ${it.text}`, itemBudget);
              const body = `  ${text}`;
              c2.content = new StyledText([
                barChunk,
                { __isChunk: true as const, text: body, fg: parseColor(ok ? theme.footerDim : theme.diffRem), attributes: 0 },
                dgPad(1 + visualWidth(body)),
              ]);
            }
            paintPanelCell(c2, theme);
          } catch (e) {
            logCrash('delegate-item', e);
          }
        }
        if (run.items.length > shown || run.dropped > 0) {
          const c3 = getDelegateCell(idx++);
          c3.visible = true;
          const lang = state.language;
          const extra = run.dropped > 0 ? tf(lang, 'delegate.extraTruncated', { n: run.dropped }) : '';
          const hidden = run.items.length - shown;
          const hiddenBody = `  ${fitAsk(`${tf(lang, 'delegate.earlierHidden', { n: hidden })}${extra}`, itemBudget)}`;
          c3.content = new StyledText([
            barChunk,
            { __isChunk: true as const, text: hiddenBody, fg: parseColor(theme.footerDim), attributes: 0 },
            dgPad(1 + visualWidth(hiddenBody)),
          ]);
          paintPanelCell(c3, theme);
        }
        const stopRow = idx++;
        const c4 = getDelegateCell(stopRow);
        c4.visible = true;
        if (opts?.withInput && !run.stopped && !run.stopRequested) {
          tree.delegateRowMap.set(stopRow, { run: ri, kind: 'stop' });
        }
        const stoppedTxt = run.stopped || run.stopRequested ? t(state.language, 'delegate.stoppedBtn') : t(state.language, 'delegate.stopBtn');
        const stopBody = `  ${fitAsk(stoppedTxt, itemBudget)}`;
        c4.content = new StyledText([
          barChunk,
          { __isChunk: true as const, text: stopBody, fg: parseColor(theme.diffRem), attributes: TextAttributes.BOLD },
          dgPad(1 + visualWidth(stopBody)),
        ]);
        paintPanelCell(c4, theme);
      }
    }
    // 未用细胞隐藏（防占布局行——同 queue/todo 池语义）
    for (; idx < tree.delegateCells.length; idx++) {
      tree.delegateCells[idx]!.content = '';
      tree.delegateCells[idx]!.visible = false;
    }
  }
  // 任务清单小视图（待发送区上方）：每条一行「✓/▸/· 内容」——完成 dim、进行中
  // accent 加粗、待办 dim；最多 4 条 + 超出「还有 N 项」提示。空清单隐藏。纯显示
  //（不参与点击——todo 状态由模型维护）。
  if (tree.todoBox) {
    tree.todoBox.visible = todoCount > 0;
    // 主题切换（/theme）每帧跟随（同 queue 面板底）
    tree.todoBox.backgroundColor = theme.footerBg;
    // 行铺满输入区宽（同 queue 口径，窄屏钳制）：短文本右补空格块自带底
    const todoStripW = heroFooterWidth(width ?? 80, hero && !!tree.footerBox);
    const todoPad = (used: number) => {
      const n = Math.max(0, todoStripW - used);
      return { __isChunk: true as const, text: ' '.repeat(n), bg: parseColor(theme.footerBg), attributes: 0 };
    };
    let idx = 0;
    if (todoCount > 0) {
      const barChunk = { __isChunk: true as const, text: ACCENT_BAR, fg: parseColor(theme.suggestBorder), bg: parseColor(theme.footerBg), attributes: 0 };
      // 顶部呼吸位（本面板为归属时）：1 空行（竖线贯通、面板底色），与对话内容不断档
      if (padCarrier === 'todo') {
        const padCell = tree.todoCells[idx++]!;
        padCell.visible = true;
        try {
          padCell.content = new StyledText([barChunk, todoPad(1)]);
          paintPanelCell(padCell, theme);
        } catch (e) {
          logCrash('todo-pad', e);
        }
      }
      for (let i = 0; i < Math.min(4, todoCount); i++) {
        const item = state.todoList[i]!;
        const done = item.status === 'completed';
        const active = item.status === 'in_progress';
        const mark = done ? '✓' : active ? '▸' : '·';
        const mid = ` ${mark} `;
        const text = fitAsk(item.content.replace(/\s+/g, ' ').trim(), Math.max(4, todoStripW - 1 - visualWidth(mid)));
        const cell = tree.todoCells[idx++]!;
        cell.visible = true;
        try {
          // 行 = 竖线 ▍ + 1 空格 + 状态标记（同 queue 面板风格，竖线连续贯通）；
          // 完成态对号走绿色加粗（深/亮主题经 diffAdd 映射），进行中走 accent 蓝加粗
          const markFg = done ? theme.diffAdd : active ? theme.accentBlue : theme.footerDim;
          cell.content = new StyledText([
            barChunk,
            { __isChunk: true as const, text: mid, fg: parseColor(markFg), attributes: TextAttributes.BOLD },
            { __isChunk: true as const, text, fg: parseColor(active ? theme.footerText : theme.footerDim), attributes: 0 },
            todoPad(1 + visualWidth(mid) + visualWidth(text)),
          ]);
          paintPanelCell(cell, theme);
        } catch (e) {
          logCrash('todo-row', e);
        }
      }
      if (todoCount > 4) {
        const c2 = tree.todoCells[idx++]!;
        c2.visible = true;
        const moreText = ` ${fitAsk(tf(state.language, 'todo.more', { n: todoCount - 4 }), Math.max(4, todoStripW - 2))}`;
        c2.content = new StyledText([
          barChunk,
          { __isChunk: true as const, text: moreText, fg: parseColor(theme.footerDim), attributes: TextAttributes.DIM },
          todoPad(1 + visualWidth(moreText)),
        ]);
        paintPanelCell(c2, theme);
      }
    }
    for (; idx < tree.todoCells.length; idx++) {
      tree.todoCells[idx]!.content = '';
      tree.todoCells[idx]!.visible = false;
    }
  }
  // 状态栏可见性：hero 模式（未开始对话）隐藏「就绪」状态，但 Ctrl+X 前缀激活时显示快捷键提示；
  // 正常交互模式需 11 行（灰色块 + 灰块外底行 + 状态栏 + 内边距），不足时隐藏状态栏；
  // 单任务模式仅需 4 行——状态栏 2 + 内边距 2）
  tree.status.visible = hero ? state.shortcutPrefix : opts?.withInput ? height >= 11 : height >= 4;
  tree.status.content = state.status;
  // OpenCode FindBar / 键盘选区提示：占用状态栏行（不遮输入框，按键由状态机消费）
  if (state.find) {
    tree.status.visible = true;
    tree.status.content = findBarText(state);
    tree.status.fg = parseColor(theme.accentBlue);
  } else if (state.kbSelect) {
    tree.status.visible = true;
    tree.status.content = selectionBarText(state);
    tree.status.fg = parseColor(theme.accentBlue);
  } else if (state.rawMode && state.status) {
    tree.status.content = `[RAW] ${state.status}`;
  }

  // 联想/提及浮层（输入区同款风格）：扁平无边框 + 输入区同底色 + 左侧深灰竖线 ▍ +
  // 与输入区同宽（像输入区的上延）+ 标题行（Commands/esc）+
  // 选项行（名称左 + 描述空格分隔）+ 上下「还有 N 个」提示行。选中行除竖线外整行桃色高亮（深字）。
  // items 全量匹配，窗口 = picker.window 行；↑/↓ 可滚动到全部。面板底部**贴住**灰色块
  //（间距 0）。选择/点击逻辑只认 items 下标（标题/提示行映射 -1，不可选中）。
  const sug = state.cmdSuggest;
  const men = state.mention;
  const picker = sug ?? men; // 二选一：/ 命令联想优先；@ 提及仅在非 / 文本时出现
  let suggestTotal = 0;
  if (tree.suggestBox) {
    tree.suggestBox.backgroundColor = theme.footerBg; // 输入区同底（主题切换跟随）
    const visible = !!picker && picker.items.length > 0;
    tree.suggestBox.visible = visible;
    // 行结构（与 rowMap 对齐）：pad（顶部留白，标题不贴面板顶边）| head | hint? | item* | hint?
    type SugRow =
      | { kind: 'pad' }
      | { kind: 'head' }
      | { kind: 'hint'; top: boolean; n: number }
      | { kind: 'item'; itemIdx: number };
    let builtRows: SugRow[] = [];
    if (visible && picker) {
      // 灰色块顶部（0-based 屏幕行）= 视口 - 根底内边距(1) - 灰色块(inputLines+4，含圆角边框) - 待发送区(pendingRows) - 任务清单(todoRows) - delegate(delegateRows)；hero 居中模式再减 heroOffset
      const footerTop = (height ?? 24) - 7 - pendingRows - todoRows - delegateRows - state.inputLines - heroOffset;
      // 紧凑下拉：内部行（含提示行）≤ 8（小视口按剩余空间收缩）——面板不铺满整个内容区，
      // 而是悬停在输入框上方的一小片下拉（用户反馈菜单铺满全屏不像“输入框上方的菜单”）
      const interiorBudget = Math.max(3, Math.min(8, footerTop - 3));
      // 窗口 = 内部行 - 预留 2 行提示位（↑/↓ 各一）；至少 1 行
      const win = Math.min(picker.items.length, Math.max(1, interiorBudget - 2));
      // 选中项收敛到合法范围（文本过滤变短时 selected 可能越界）
      if (picker.selected < 0 || picker.selected >= picker.items.length) picker.selected = 0;
      // 滚动位置收敛到合法区间（文本过滤变短时 top 可能越界）；且选中项必须在窗口内
      // ——交互层 ↑/↓ 已维护，这里兜底外部状态变更（用户反馈“超过一屏无法翻页”的回归防线）
      let top = Math.min(picker.top, Math.max(0, picker.items.length - win));
      if (picker.selected < top) top = picker.selected;
      else if (picker.selected >= top + win) top = Math.max(0, Math.min(picker.items.length - win, picker.selected - win + 1));
      picker.top = top;
      picker.window = win; // 交互层（↑/↓ 滚动）读它
      const above = top; // 窗口上方还有的项数
      const below = Math.max(0, picker.items.length - (top + win)); // 窗口下方还有的项数
      // 组装行：顶部留白 + 标题 + [↑ 提示?] + 选项* + [↓ 提示?]（无分组头，用户要求移除 section 组标题）
      const rows: SugRow[] = [{ kind: 'pad' }, { kind: 'head' }];
      if (above > 0) rows.push({ kind: 'hint', top: true, n: above });
      for (let k = top; k < top + win; k++) {
        rows.push({ kind: 'item', itemIdx: k });
      }
      if (below > 0) rows.push({ kind: 'hint', top: false, n: below });
      // 内部行 → items 下标映射（-1 = 标题/提示行，不可选中/点击）
      const rowMap: number[] = rows.map((r) => (r.kind === 'item' ? r.itemIdx : -1));
      tree.suggestRowMap = rowMap;
      suggestTotal = rows.length;
      // 行装配：标题 / 选项（名称左 + 描述**空格分隔**，不右对齐）/ 提示
      const vw = width ?? 80;
      const lang = state.language;
      type SugLine =
        | { kind: 'head' }
        | { kind: 'hint'; text: string }
        | { kind: 'item'; left: string; right: string; itemIdx: number; selected: boolean };
      const lines: SugLine[] = [];
      for (const r of rows) {
        if (r.kind === 'head') {
          lines.push(r);
          continue;
        }
        if (r.kind === 'pad') {
          // 顶部留白行：空文本（hint 分支渲染为竖线 + 整行底色空白）
          lines.push({ kind: 'hint', text: '' });
          continue;
        }
        if (r.kind === 'hint') {
          lines.push({ kind: 'hint', text: tf(lang, 'suggest.hint', { arrow: r.top ? '↑' : '↓', n: r.n }) });
          continue;
        }
        const k = r.itemIdx;
        const selected = k === picker.selected;
        if (men) {
          // 精简无图标（用户要求）：目录自带尾 `/` 区分，文件裸路径
          const label = `${picker.items[k]!}`;
          lines.push({ kind: 'item', left: label, right: '', itemIdx: k, selected });
          continue;
        }
        const cmd = findCommand(picker.items[k]!);
        // 描述不预截断（DESC_COLS 32 列是「面板自适应定宽」时代的遗留）——渲染层按行
        // 剩余宽截断（truncTo line.right），面板全宽/hero 0.75 宽下简介可读到完整
        const desc = lang === 'en' && cmd?.descriptionEn ? cmd.descriptionEn : cmd?.description ?? '';
        lines.push({ kind: 'item', left: `/${picker.items[k]}`, right: desc, itemIdx: k, selected });
      }
      const headTitle = t(lang, men ? 'suggest.filesTitle' : 'suggest.commandsTitle');
      // 与输入区同宽同左：正常模式 footer 撑满（视口 - 根 padding 2）；hero 居中模式
      // footer 为可用宽 0.75 居中（窄屏钳制到可用宽内）——下拉像输入区的上延。
      const heroFooter = hero && !!tree.footerBox;
      const footerW = heroFooterWidth(vw, heroFooter);
      tree.suggestBox.width = footerW;
      // hero 水平居中与 yoga 同式：内容盒左 1 + round(剩余/2)（floor 半列差 1 → 与输入区错开）
      tree.suggestBox.left = heroFooter ? Math.max(1, 1 + Math.round((vw - 2 - footerW) / 2)) : 1;
      // 无边框 → 末行**贴住灰色块**（间距 0），顶部 ≥0
      tree.suggestBox.top = Math.max(0, footerTop - suggestTotal);
      // 可点击区域 = 面板全部行：行 i → 事件坐标 y = top + i
      tree.suggestRect = { top: tree.suggestBox.top, bottom: tree.suggestBox.top + suggestTotal - 1 };
      const padTo = (s: string, w: number): string => s + ' '.repeat(Math.max(0, w - visualWidth(s)));
      const truncTo = (s: string, w: number): string => {
        if (w < 2 || visualWidth(s) <= w) return s;
        const cut = fitCount(s, w - 1);
        return `${s.slice(0, Math.max(0, cut))}…`;
      };
      // 行宽恒为 footerW：首列深灰 ▍（同输入区蓝线写法，颜色换深灰）+ 1 列空格 + 内容铺满
      const barFg = parseColor(theme.suggestBorder);
      const barBg = parseColor(theme.footerBg);
      const restW = Math.max(8, footerW - 1); // ▍ 之后的内容列（空格 + 文本 + 填充）
      const barChunk = { __isChunk: true as const, text: ACCENT_BAR, fg: barFg, bg: barBg, attributes: 0 };
      for (let i = 0; i < tree.suggestCells.length; i++) {
        const cell = tree.suggestCells[i];
        const line = lines[i];
        if (!picker || !line) {
          cell.visible = false;
          continue;
        }
        cell.visible = true;
        try {
          if (line.kind === 'head') {
            // 标题左 + esc 右对齐（铺满整宽）
            const title = truncTo(headTitle, restW - 1 - 3);
            const headPad = padTo(title, restW - 1 - 3);
            cell.content = new StyledText([
              barChunk,
              { __isChunk: true as const, text: ` ${headPad}`, fg: parseColor(theme.suggestText), bg: barBg, attributes: TextAttributes.BOLD },
              { __isChunk: true as const, text: 'esc', fg: parseColor(theme.footerDim), bg: barBg, attributes: 0 },
            ]);
          } else if (line.kind === 'hint') {
            // 提示行：dim，不可选中/点击
            const body = truncTo(line.text, restW - 1);
            cell.content = new StyledText([
              barChunk,
              { __isChunk: true as const, text: ` ${padTo(body, restW - 1)}`, fg: parseColor(theme.suggestText), bg: barBg, attributes: TextAttributes.DIM },
            ]);
          } else {
            // 选项行：名称左（选中除竖线外整行桃底深字）+ 描述**空格分隔、不右对齐**
            // （用户要求：右侧文本和左侧命令用空格分割即可，不做列对齐）
            const selected = line.selected;
            const left = truncTo(line.left, Math.max(4, restW - 5));
            const rightAvail = Math.max(0, restW - 3 - visualWidth(left));
            const right = rightAvail >= 2 ? truncTo(line.right, rightAvail) : '';
            const body = ` ${left}  ${right}`;
            // 补齐到 restW（与标题/提示行同式铺满整行；旧式 restW-1-body 使短简介行差 1 列不满宽）
            const trail = ' '.repeat(Math.max(0, restW - visualWidth(body)));
            if (selected) {
              cell.content = new StyledText([
                barChunk,
                { __isChunk: true as const, text: `${body}${trail}`, fg: parseColor(theme.suggestSelFg), bg: parseColor(theme.suggestSelBg), attributes: 0 },
              ]);
            } else {
              cell.content = new StyledText([
                barChunk,
                { __isChunk: true as const, text: ` ${left}  `, fg: parseColor(theme.suggestText), bg: barBg, attributes: 0 },
                { __isChunk: true as const, text: `${right}${trail}`, fg: parseColor(theme.suggestText), bg: barBg, attributes: TextAttributes.DIM },
              ]);
            }
          }
        } catch (e) {
          logCrash('suggest-row', e);
        }
      }
      } else {
        tree.suggestRect = null;
        tree.suggestRowMap = [];
      }
    }

  // 命令选择浮层（通用菜单 / 全局命令面板共用）：
  // 绝对定位、底边贴住灰色块；每帧按视口重算位置，行内容原地更新（细胞池复用）。
  // 审批/提问优先级更高：即使 palette 此前已打开，也先隐藏浮层避免遮挡安全关键交互。
  if (tree.menuOverlay) {
    tree.menuOverlay.backgroundColor = theme.footerBg;
    const palette = state.palette;
    const menu = state.menu;
    const modalAbove = !!(state.approval || state.ask);
    const resetRowMap = (): void => {
      tree.menuRowMap = [];
      tree.menuRowMapKind = 'none';
    };
    if (modalAbove) {
      tree.menuOverlay.visible = false;
      resetRowMap();
    } else if (palette) {
      // 全局命令面板：复用输入区同宽同左、底边贴灰块的 menuOverlay；不另建第三套样式。
      const vwMenu = width ?? 80;
      const heroFooter = hero && !!tree.footerBox;
      const footerW = heroFooterWidth(vwMenu, heroFooter);
      const panelW = Math.max(12, footerW - 1);
      // 总预算上限 18 行；至少给标题/搜索/操作提示留出空间，面板不盖住输入区。
      const maxPanelRows = Math.max(5, Math.min(18, footerTop - 1));
      const panelRows = palettePanelRows(palette, panelW, state.language, maxPanelRows);
      tree.menuOverlay.backgroundColor = theme.footerBg;
      tree.menuOverlay.visible = true;
      tree.menuOverlay.top = Math.max(1, footerTop - panelRows.length);
      tree.menuOverlay.left = heroFooter ? Math.max(1, 1 + Math.round((vwMenu - 2 - footerW) / 2)) : 1;
      tree.menuOverlay.width = panelW + 1; // 竖线 1 列 + 卡片 panelW = 输入区同宽
      if (tree.menuBar) {
        tree.menuBar.height = panelRows.length;
        tree.menuBar.content = Array(panelRows.length).fill(ACCENT_BAR).join('\n');
        tree.menuBar.fg = parseColor(theme.suggestBorder);
        tree.menuBar.bg = parseColor(theme.footerBg);
      }
      const rowMap: number[] = [];
      for (const r of panelRows) rowMap.push(r.menuIdx ?? -1);
      tree.menuRowMap = rowMap;
      tree.menuRowMapKind = 'palette';
      for (let i = 0; i < tree.menuCells.length; i++) {
        const cell = tree.menuCells[i]!;
        if (i >= panelRows.length) {
          // 清掉上一菜单/上一帧的长表尾部，避免隐藏 cell 残留旧内容
          cell.visible = false;
          cell.content = '';
          continue;
        }
        cell.visible = true;
        try {
          applyRowToCell(cell, panelRows[i]!, theme);
          cell.bg = parseColor(theme.footerBg);
        } catch (e) {
          logCrash('palette-row', e);
        }
      }
    } else if (menu) {
      const isModel = menu.id === 'model';
      const panelBg = isModel ? theme.suggestBg : theme.footerBg;
      tree.menuOverlay.backgroundColor = panelBg;
      // 与输入区同宽同左、底边贴住灰色块（footerTop = 灰块顶，hero 居中模式按 heroOffset
      // 钳到居中灰块上缘）——像联想下拉一样是输入区的上延（用户要求：不居中显示、
      // 打开面板不得把输入区拉到底部）；超高时 menuMaxVisible 内部滚动
      const vwMenu = width ?? 80;
      const heroFooter = hero && !!tree.footerBox;
      const footerW = heroFooterWidth(vwMenu, heroFooter);
      const panelW = Math.max(12, footerW - 1); // 卡片宽 = 输入区宽 - 左侧竖线 1 列
      // 通用菜单预留 6 行；模型 sheet 另加标题下/快捷键上留白及输入区间隔，
      // 共预留 9 行，保证窗口上下提示同时出现时仍不遮住输入区。
      const menuMaxVisible = Math.max(isModel ? 1 : 2, Math.min(12, footerTop - (isModel ? 9 : 6)));
      const panelRows = isModel
        ? modelMenuRows(menu, panelW, state.language, menuMaxVisible, theme)
        : menuPanelRows(menu, panelW, state.language, menuMaxVisible);
      tree.menuOverlay.visible = true;
      tree.menuOverlay.top = Math.max(1, footerTop - panelRows.length - (isModel ? 1 : 0));
      tree.menuOverlay.left = heroFooter ? Math.max(1, 1 + Math.round((vwMenu - 2 - footerW) / 2)) : 1;
      tree.menuOverlay.width = panelW + 1; // 显式宽度（竖线 1 列 + 卡片 panelW）= 输入区同宽
      // 左侧深灰竖线：按面板行数同步（同输入区蓝线按 inputLines 同步）
      if (tree.menuBar) {
        tree.menuBar.height = panelRows.length;
        tree.menuBar.content = Array(panelRows.length).fill(ACCENT_BAR).join('\n');
        tree.menuBar.fg = parseColor(isModel ? panelBg : theme.suggestBorder);
        tree.menuBar.bg = parseColor(panelBg);
      }
      // 菜单行 → 选项下标映射（点击命中用；标题 0 / 提示 / 底边 = -1）：
      // 直接取每行自带的 menuIdx（窗口滚动后行与下标不再连续，逐行标记最稳）；
      // 事件坐标 y = overlay.top + 1 + i（与联想浮层 suggestRect 同一坐标系：浮层顶边框占 1 行）
      const rowMap: number[] = [];
      for (const r of panelRows) rowMap.push(r.menuIdx ?? -1);
      tree.menuRowMap = rowMap;
      tree.menuRowMapKind = 'menu';
      for (let i = 0; i < tree.menuCells.length; i++) {
        const cell = tree.menuCells[i]!;
        if (i >= panelRows.length) {
          cell.visible = false;
          cell.content = '';
          continue;
        }
        cell.visible = true;
        try {
          applyRowToCell(cell, panelRows[i]!, theme);
          cell.bg = parseColor(panelBg); // 复用细胞时清除上一菜单底色
        } catch (e) {
          logCrash('menu-row', e);
        }
      }
    } else {
      tree.menuOverlay.visible = false;
      resetRowMap();
    }
  }

  // 命令输出面板浮层（所有 / 命令的独立窗口）：绝对定位、水平垂直居中；
  // 行内容原地更新（细胞池复用）。超高时 cmdPanelRows 折行 + 垂直滚动。
  if (tree.cmdPanelOverlay) {
    tree.cmdPanelOverlay.backgroundColor = theme.footerBg; // 输入区同底（主题切换跟随），不透明浮于对话流之上
    const panel = state.cmdPanel;
    if (!panel) {
      tree.cmdPanelOverlay.visible = false;
    } else {
      // 与输入区同宽同左、底边贴住灰色块（同菜单浮层；hero 居中模式保持 hero 不拉底）
      const vwPanel = width ?? 80;
      const heroFooter = hero && !!tree.footerBox;
      const footerW = heroFooterWidth(vwPanel, heroFooter);
      const panelW = Math.max(12, footerW - 1); // 卡片宽 = 输入区宽 - 左侧竖线 1 列
      const panelRows = cmdPanelRows(panel, panelW, footerTop, state.language);
      // 细胞池按需惰性扩容（只增不减，不销毁重建），超高终端不再截断底部行与关闭提示
      if (tree.cmdPanelContent) {
        while (tree.cmdPanelCells.length < panelRows.length) {
          const c = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
          tree.cmdPanelContent.add(c);
          tree.cmdPanelCells.push(c);
        }
      }
      tree.cmdPanelOverlay.visible = true;
      tree.cmdPanelOverlay.top = Math.max(1, footerTop - panelRows.length);
      tree.cmdPanelOverlay.left = heroFooter ? Math.max(1, 1 + Math.round((vwPanel - 2 - footerW) / 2)) : 1;
      tree.cmdPanelOverlay.width = panelW + 1; // 显式宽度（竖线 1 列 + 卡片 panelW）= 输入区同宽
      // 左侧深灰竖线：按面板行数同步
      if (tree.cmdPanelBar) {
        tree.cmdPanelBar.height = panelRows.length;
        tree.cmdPanelBar.content = Array(panelRows.length).fill(ACCENT_BAR).join('\n');
        tree.cmdPanelBar.fg = parseColor(theme.suggestBorder);
        tree.cmdPanelBar.bg = parseColor(theme.footerBg);
      }
      for (let i = 0; i < tree.cmdPanelCells.length; i++) {
        const cell = tree.cmdPanelCells[i];
        if (i >= panelRows.length) {
          cell.visible = false;
          continue;
        }
        cell.visible = true;
        try {
          applyRowToCell(cell, panelRows[i], theme);
          paintPanelCell(cell, theme); // 行自带底（同菜单浮层）
        } catch (e) {
          logCrash('cmdpanel-row', e);
        }
      }
    }
  }

  // 右上角 toast（扁平无边框）：图标着色 + 正文 dim，不占对话流、不阻塞输入。
  // 绝对定位右上角（top=1、右缘=1）；宽度按文本显示宽重算（clamp 到视口内，长文截断）。
  // 图标色：success 绿 / error 红 / info 无图标；正文恒 dim 灰（原来整行高亮太刺眼）。
  if (tree.toastBox && tree.toastIcon && tree.toastCell) {
    const toast = state.toast;
    if (!toast || Date.now() >= toast.expiresAt) {
      if (toast) state.toast = null; // 过期：repaintTree 兜底清除（pushToast 定时器也会清）
      tree.toastBox.visible = false;
    } else {
      // 文案自带 ✓/✕ 前缀（拖选复制 pushToast 的「✓ 已复制」）→ 剥掉，由图标格统一着色
      const text = toast.text.replace(/^[✓✕]\s*/, '');
      const categoryIcon: Record<string, string> = { permission: '⚠', question: '?', done: '✓', error: '✕', subagent: '↳', info: 'ℹ' };
      const icon = toast.category ? (categoryIcon[toast.category] ?? '') : (toast.type === 'success' ? '✓' : toast.type === 'error' ? '✕' : '');
      const avail = Math.max(8, (width ?? 80) - 4); // 视口 - 右缘 1 - 根 padding 1 - 余量
      const iconW = icon ? visualWidth(icon) + 1 : 0; // 图标 + gap 1 列
      const textW = visualWidth(text);
      const w = Math.min(iconW + textW, avail);
      // 浮层宽度由内容自适应（OpenTUI 由子文本决定宽，显式 width 会压缩内部）
      tree.toastBox.top = 1;
      tree.toastBox.left = Math.max(1, (width ?? 80) - w - 1); // 右缘贴视口右边界
      tree.toastIcon.content = icon;
      tree.toastIcon.visible = icon !== '';
      // 成功绿（diffAdd）/ 错误红（diffRem，深浅主题均为高对比红色语义）
      const iconColor = toast.category === 'done' ? theme.diffAdd
        : toast.category === 'error' ? theme.diffRem
        : toast.category === 'permission' ? theme.diffRem
        : toast.category === 'question' ? theme.accentBlue
        : toast.category === 'subagent' ? theme.diffAdd
        : toast.type === 'success' ? theme.diffAdd : toast.type === 'error' ? theme.diffRem : theme.footerDim;
      tree.toastIcon.fg = parseColor(iconColor);
      tree.toastCell.visible = true;
      tree.toastCell.content = textW > avail - iconW ? text.slice(0, Math.max(0, fitCount(text, avail - iconW - 1))) + '…' : text;
      tree.toastCell.fg = parseColor(theme.footerDim);
      tree.toastBox.visible = true;
    }
  }

  const rows = computeRows(state, { height, width }, opts);
  tree.lastRows = rows; // 供拖选字符级定位（x → 行内列 → 字符）与 up 时提取选区文本
  const anchor = tree.status; // 内容行始终插在状态栏之前（联想列表是独立浮层，不在内容流里）
  while (tree.cells.length < rows.length) {
    // 池增长：新建细胞插到状态栏前（一次原生分配；此后原位更新不再分配）
    const cell = new TextRenderable(ctx, { content: '', wrapMode: 'none' });
    tree.cells.push(cell);
    tree.root.insertBefore(cell, anchor);
  }
  // 刷新卡片/思考/审批命中区域。**坐标语义（探针实测）**：根 Box 有 paddingY:1，
  // 内容行 i 渲染在屏幕帧第 i+1 行（0-based 帧行）；终端上报 SGR wireY = 1-based
  // 行号，OpenTUI 解析后事件 y = wireY - 1 = 帧行。因此**事件 y = i + 1**——
  // rect 必须按事件坐标登记（旧实现用 i，与真实事件 y 差 1：单行收起模块
  //（+ thinking / tokens 汇总）唯一一行永远点不中，需点别处触发重绘后恰巧命中）。
  tree.cardRects.clear();
  tree.thinkingRects.clear();
  tree.tokensRects.clear();
  tree.fileRects.clear();
  tree.approvalRect = null;
  tree.approvalHintY = null;
  for (let i = 0; i < tree.cells.length; i++) {
    const cell = tree.cells[i];
    if (i >= rows.length) {
      cell.visible = false; // 行数减少：隐藏多余细胞，不销毁
      continue;
    }
    cell.visible = true;
    try {
      // 拖选高亮：选区命中的行按选中列范围重绘底色/文字色（markRowSelected 克隆重建 chunks）
      let r = rows[i];
      if (tree.sel && i >= 0 && i < rows.length) r = selecRow(rows, i, tree.sel, theme) ?? r;
      applyRowToCell(cell, r, theme);
    } catch (e) {
      // 单行失败保留旧内容，不让整帧挂掉；连续相同错误只记一次（防刷爆日志）
      const msg = e instanceof Error ? e.message : String(e);
      if (msg !== lastRowError) {
        lastRowError = msg;
        logCrash('repaint-row', e);
      }
    }
    const y = i + 1; // 内容行 i → 事件 y（根 paddingY:1 下移一行，见上注释）
    const cardId = rows[i].cardId;
    if (cardId !== undefined) {
      const rect = tree.cardRects.get(cardId);
      if (rect) rect.bottom = y;
      else tree.cardRects.set(cardId, { top: y, bottom: y });
    }
    const thinkingIdx = rows[i].thinkingIdx;
    if (thinkingIdx !== undefined) tree.thinkingRects.set(y, thinkingIdx);
    const tokensIdx = rows[i].tokensIdx;
    if (tokensIdx !== undefined) tree.tokensRects.set(y, tokensIdx);
    // 本地文件链接：行内列 c → 事件 x = 1 + c（根 paddingX:1，与 y = i + 1 同坐标系）
    const fileLinks = rows[i].fileLinks;
    if (fileLinks && fileLinks.length > 0) tree.fileRects.set(y, fileLinks);
    if (rows[i].approvalId !== undefined) {
      if (tree.approvalRect) tree.approvalRect.bottom = y;
      else tree.approvalRect = { top: y, bottom: y };
      if (rows[i].approvalHint) tree.approvalHintY = y;
    }
  }
  // ask_user 提问面板（输入区上方）：**扁平面板 + 独立自定义输入**——? 问题（单选/多选，
  // cyan 加粗同命令面板标题）+ 每行 `[x] A) 选项` + 自定义行（面板**自己独立的输入缓冲**
  // `ask.custom`，打字进面板不进主输入框——用户要求；光标 ▏ 提示输入位置）+ `✓ 确认（Enter）`
  // 提交行 + 提示行。顶部留白 1 行（同命令面板）。高亮行 `›` 前缀。
  if (tree.askBox) {
    const a = state.ask;
    tree.askBox.visible = !!a && !!opts?.withInput;
    tree.askRowMap.clear();
    if (a && opts?.withInput) {
      tree.askBox.backgroundColor = theme.footerBg; // 主题切换（/theme）每帧跟随（同命令面板底色）
      const lang = state.language;
      const askW = heroFooterWidth(width ?? 80, hero && !!tree.footerBox);
      const askInnerW = Math.max(10, askW - 2); // askBox 有 paddingX:1
      const aRows: { text: string; style: { dim?: boolean; bold?: boolean; fg?: string } }[] = [];
      aRows.push({ text: ' ', style: {} }); // 顶部留白 1 行（同命令面板——空文本高度 0，单空格占位）
      const modeTag = a.multiple ? t(lang, 'ask.multiple') : t(lang, 'ask.single');
      const modeSuffix = `（${modeTag}）`;
      const qCount = a.questions?.length ?? 1;
      const qIdx = a.index ?? 0;
      const progressPrefix = qCount > 1 ? `[${qIdx + 1}/${qCount}${a.header ? ` · ${a.header}` : ''}] ` : '';
      aRows.push({
        text: `? ${progressPrefix}${fitAsk(a.question, Math.max(6, askInnerW - 2 - visualWidth(modeSuffix) - visualWidth(progressPrefix)))}${modeSuffix}`,
        style: { fg: 'cyan', bold: true },
      });
      const optCols = Math.max(10, askInnerW - 6);
      const window = askPanelWindow(state, height ?? 24, todoRows + pendingRows + delegateRows);
      const optionRows = new Map<number, number>();
      if (window.above > 0) aRows.push({ text: tf(lang, 'suggest.hint', { arrow: '↑', n: window.above }), style: { dim: true } });
      for (let i = window.top; i < window.end; i++) {
        const on = a.selected.has(i);
        const cur = a.cursor === i;
        const desc = a.optionDescriptions?.[i];
        const rawOption = `${i < 26 ? String.fromCharCode(65 + i) : i + 1}) ${a.options[i]!}${desc ? ` — ${desc}` : ''}`;
        const label = fitAsk(rawOption, Math.max(4, optCols - 4));
        optionRows.set(aRows.length, i);
        aRows.push({
          text: `${cur ? '›' : ' '} [${on ? 'x' : ' '}] ${label}`,
          style: cur ? { fg: theme.accentBlue, bold: true } : on ? { bold: true } : {},
        });
      }
      if (window.below > 0) aRows.push({ text: tf(lang, 'suggest.hint', { arrow: '↓', n: window.below }), style: { dim: true } });
      const curCustom = a.cursor === a.options.length;
      const customOn = a.custom.trim().length > 0;
      // 独立输入行：有内容显示内容、无内容显示占位；光标在高亮行时追加 ▏（输入位置提示）
      const customPrefix = `${curCustom ? '›' : ' '} [${customOn ? 'x' : ' '}] ${t(lang, 'ask.custom')}：`;
      const customBudget = Math.max(4, askInnerW - visualWidth(customPrefix) - (curCustom ? 1 : 0));
      const customText = a.custom ? fitAsk(a.custom, customBudget) : fitAsk(t(lang, 'ask.customPlaceholder'), customBudget);
      const customRow = aRows.length;
      aRows.push({
        text: `${customPrefix}${customText}${curCustom ? '▏' : ''}`,
        style: curCustom ? { fg: theme.accentBlue, bold: true } : customOn ? { bold: true } : { dim: true },
      });
      const confirmLabel = qCount > 1 && qIdx < qCount - 1 ? t(lang, 'ask.next') : t(lang, 'ask.confirm');
      aRows.push({ text: `✓ ${confirmLabel}（Enter）`, style: { fg: 'green', bold: true } });
      aRows.push({ text: t(lang, qCount > 1 ? 'ask.hintMulti' : 'ask.hint'), style: { dim: true } });
      // 每行按视觉宽截断后再右补齐铺满面板宽（CJK/英文长提示均不溢出）
      for (const r of aRows) r.text = padRowToWidth(fitAsk(r.text, askInnerW), askInnerW);
      for (let i = 0; i < tree.askCells.length; i++) {
        const cell = tree.askCells[i];
        if (i >= aRows.length) {
          cell.visible = false;
          continue;
        }
        cell.visible = true;
        applyRowToCell(cell, aRows[i], theme);
        paintPanelCell(cell, theme);
      }
      // 空态/多行/缩放会改变实际布局位置；只记相对行，命中时读取细胞 screenY。
      for (const [row, idx] of optionRows) tree.askRowMap.set(row, { kind: 'opt', idx });
      tree.askRowMap.set(customRow, { kind: 'custom' });
      tree.askRowMap.set(customRow + 1, { kind: 'confirm' });
    }
  }
}

/**
 * 把一行按选区换算成选中列范围并应用高亮（markRowSelected）。
 * 选区用行下标 + 显示列（相对行首）；起点/终点行只选部分列，中间行整行高亮。
 * 行不在选区范围内 → null（原样渲染）。
 */
function selecRow(rows: Row[], i: number, sel: TuiSelection, theme: TuiTheme): Row | null {
  // 归一化：把 anchor/focus 整理成 [start, end]（行优先排序）
  const a = { row: sel.aRow, col: sel.aCol };
  const f = { row: sel.fRow, col: sel.fCol };
  const s = a.row < f.row || (a.row === f.row && a.col <= f.col) ? a : f;
  const e = a.row < f.row || (a.row === f.row && a.col <= f.col) ? f : a;
  if (i < s.row || i > e.row) return null;
  const row = rows[i];
  const aCol = i === s.row ? s.col : 0;
  const bCol = i === e.row ? e.col : row.text.length * 4; // 中间行取到底（超宽可被 colToChar 截断）
  return markRowSelected(row, aCol, bCol, theme);
}

/** OpenTUI 鼠标事件的结构化子集（滚轮滚动 + 点击展开卡片用） */
interface MouseEventLike {
  type?: string;
  scroll?: { direction?: string; delta?: number };
  /** 坐标：0-based 事件坐标（无边框布局；内容行 i 位于 y = i） */
  x?: number;
  y?: number;
  /** 按钮：0 = 左键（MouseButton.LEFT） */
  button?: number;
}

/**
 * 根 Box 鼠标事件处理器（startTui 挂载；导出供快照用同一真实代码路径测试）：
 * 滚轮上/下 → 滚动意图（每格约 3 行），与键盘滚动同一套机制；只在 scroll 类型事件时
 * 消费，点击/移动保持默认行为（不干扰输入框聚焦）。同方向连续滚轮累加步长——
 * 帧执行期间到达的多格并入同一意图，由尾沿补帧一次性消费，快速连滚不丢格。
 * 左键点击优先级：① 审批/提问 ② 全局命令面板 ③ 菜单浮层选项行（选中并确认，等同数字键+Enter）
 * ④ 命令联想/@ 提及浮层 ⑤ 待发送消息选中 ⑥ 思考/token 模块展开收起 ⑦ 工具卡片。
 * 浮层打开时点击不穿透到下层内容（避免误触被遮挡的工具卡片）。
 * 坐标语义：MouseEvent.y 为 0-based（实测 SGR y 减 1）；repaintTree 已把
 * 每个可见卡片/思考行按事件坐标登记（内容行 i → y = i）。
 */
export function handleTuiMouseEvent(
  e: MouseEventLike,
  tree: TuiTree,
  state: TuiState,
  width: number,
  paint: () => Promise<void>,
  session?: { paint?: () => Promise<unknown> } | null,
  autoCloseDelayMs = 1500,
  /** 点击本地文件链接时的回调（startTui 注入：挂起 TUI → $EDITOR 打开 → 恢复 + 重绘）；未注入则命中链接不消费 */
  onOpenFile?: (path: string) => void,
): void {
  const withinX = (box: BoxRenderable | null): boolean => !!box && typeof e.x === 'number' &&
    e.x >= box.screenX && e.x < box.screenX + box.width;
  const mark = tree.omniTitle;
  if (e.type === 'down' && e.button === 0 && mark?.visible &&
      !state.menu && !state.palette && !state.ask && !tree.suggestBox?.visible && !tree.cmdPanelOverlay?.visible &&
      typeof e.x === 'number' && typeof e.y === 'number') {
    const cell = tree.omniCells[0];
    if (cell && e.x >= cell.screenX && e.x < cell.screenX + cell.width &&
        e.y >= cell.screenY && e.y < cell.screenY + HERO_LINES) {
      state.markSpinAxis = randomOmniMarkAxis(state.markSpinStartedAt > 0 ? state.markSpinAxis : null);
      state.markSpinStartedAt = Date.now();
      void paint();
      return;
    }
  }
  // 任何模态浮层打开时清掉陈旧选区，避免拖选状态截留模态鼠标事件
  if (state.menu || state.palette || state.cmdPanel || state.ask || state.approval) {
    if (tree.sel) tree.sel = null;
  }
  // —— 拖选复制与内容行纯点击（字符级精选取中，见 AGENTS.md）——
  // 按下内容行先建选区，松开时：发生位移 → 复制选区并弹 toast；纯点击（未拖动）→
  // 再触发文件链接 / 思考 / token / 工具卡片切换，避免拖选复制中途误折叠思考块/卡片。
  if (tree.sel) {
    if (e.type === 'up' && e.button === 0) {
      const sel = tree.sel;
      tree.sel = null;
      if (selectionMoved(sel)) {
        const text = selectionText(tree.lastRows, sel);
        if (text) {
          copyTextToClipboard(text);
          pushToast(state, t(state.language, 'toast.copied'), 'success');
        }
      } else {
        const clickY = typeof e.y === 'number' ? e.y : sel.aRow + 1;
        const clickX = typeof e.x === 'number' ? e.x : sel.aCol + 1;
        const links = tree.fileRects.get(clickY);
        let opened = false;
        if (links && onOpenFile) {
          const col = clickX - 1;
          for (const l of links) {
            if (col >= l.col && col < l.col + l.width) {
              onOpenFile(l.path);
              opened = true;
              break;
            }
          }
        }
        if (!opened) {
          if (!hitTestThinking(state, tree.thinkingRects, clickY)) {
            if (!hitTestTokens(state, tree.tokensRects, clickY)) {
              hitTestCard(state, tree.cardRects, clickY);
            }
          }
        }
      }
      void paint();
      return;
    }
    if (e.type === 'drag' && typeof e.x === 'number' && typeof e.y === 'number') {
      tree.sel.fRow = Math.max(0, e.y - 1);
      tree.sel.fCol = Math.max(0, e.x - 1);
      void paint();
      return;
    }
  }
  // 全局命令面板（Ctrl+P）：审批/提问之外的最高鼠标优先级；滚轮移动选择、点击执行，
  // 面板外点击/滚动不穿透到下层内容或命令输出面板。关闭时清掉 rowMap/选区并恢复输入焦点。
  if (state.palette && !state.approval && !state.ask) {
    if (e.type === 'scroll' && e.scroll) {
      const dir = e.scroll.direction;
      if (dir === 'up' || dir === 'down') {
        const step = Math.min(6, Math.max(1, Math.round(e.scroll.delta ?? 1)));
        movePaletteSelection(state.palette, dir === 'up' ? -step : step, { wrap: false });
        void paint();
      }
      return;
    }
    if (
      e.type === 'down' &&
      e.button === 0 &&
      typeof e.y === 'number' &&
      tree.menuOverlay &&
      tree.menuRowMapKind === 'palette' &&
      withinX(tree.menuOverlay)
    ) {
      const overlayTop = (tree.menuOverlay.top ?? 0) as number;
      const panelIdx = e.y - overlayTop;
      const resultIdx = panelIdx >= 0 && panelIdx < tree.menuRowMap.length ? tree.menuRowMap[panelIdx] ?? -1 : -1;
      const entry = resultIdx >= 0 ? state.palette.results[resultIdx] : undefined;
      if (entry) {
        state.palette.selectedIndex = resultIdx;
        state.palette = null;
        tree.menuOverlay.visible = false;
        tree.menuRowMap = [];
        tree.menuRowMapKind = 'none';
        tree.sel = null;
        tree.input?.focus();
        state.paletteExecute?.(entry);
        void paint();
      }
    }
    return;
  }
  // 菜单浮层（/theme /permission /settings language 等）：点击选项行 = 选中并确认；
  // 滚轮上下滚动高亮项（跳过分组头）；面板外点击不穿透。
  if (state.menu) {
    if (e.type === 'scroll' && e.scroll) {
      const dir = e.scroll.direction;
      if (dir === 'up' || dir === 'down') {
        const step = Math.min(6, Math.max(1, Math.round(e.scroll.delta ?? 1)));
        const opts = state.menu.options;
        const delta = dir === 'up' ? -1 : 1;
        let idx = state.menu.selectedIndex;
        for (let s = 0; s < step; s++) {
          let next = idx + delta;
          while (next >= 0 && next < opts.length && opts[next]?.group) next += delta;
          if (next >= 0 && next < opts.length) idx = next;
          else break;
        }
        state.menu.selectedIndex = idx;
        void paint();
      }
      return;
    }
    if (e.type === 'down' && e.button === 0 && typeof e.y === 'number' && tree.menuOverlay && tree.menuRowMapKind === 'menu' && withinX(tree.menuOverlay)) {
      const overlayTop = (tree.menuOverlay.top ?? 0) as number;
      const panelIdx = e.y - overlayTop;
      const optIdx = panelIdx >= 0 && panelIdx < tree.menuRowMap.length ? tree.menuRowMap[panelIdx] : -1;
      if (optIdx >= 0) {
        state.menu.selectedIndex = optIdx;
        confirmMenu(state);
        scheduleCmdPanelAutoClose(state, session, autoCloseDelayMs);
        state.drainMenuIntents?.();
        void paint();
      }
    }
    return;
  }
  // 命令输出面板浮层打开时：支持滚轮滚动面板内容，点击不穿透到下层内容
  if (state.cmdPanel) {
    if (e.type === 'scroll' && e.scroll) {
      const dir = e.scroll.direction;
      if (dir === 'up' || dir === 'down') {
        const lines = Math.min(6, Math.max(1, Math.round(e.scroll.delta ?? 1) * 3));
        state.cmdPanel.scroll = Math.max(0, state.cmdPanel.scroll + (dir === 'up' ? -lines : lines));
        void paint();
      }
    }
    return;
  }
  // 滚轮：ask 面板内滚动 ask 选项；其余位置滚动内容流
  if (e.type === 'scroll' && e.scroll) {
    const dir = e.scroll.direction;
    if (dir !== 'up' && dir !== 'down') return;
    const overAsk =
      !!state.ask &&
      tree.askBox?.visible &&
      ((e.x === undefined && e.y === undefined) ||
        (withinX(tree.askBox) &&
          typeof e.y === 'number' &&
          e.y >= tree.askBox.screenY &&
          e.y < tree.askBox.screenY + tree.askBox.height));
    if (overAsk && state.ask) {
      const step = Math.min(6, Math.max(1, Math.round(e.scroll.delta ?? 1)));
      state.ask.cursor =
        dir === 'up'
          ? Math.max(0, state.ask.cursor - step)
          : Math.min(state.ask.options.length, state.ask.cursor + step);
      void paint();
      return;
    }
    const action = dir === 'up' ? 'line-up' : 'line-down';
    const lines = Math.min(6, Math.max(1, Math.round(e.scroll.delta ?? 1) * 3));
    const prev = state.scrollIntent;
    state.scrollIntent =
      prev && prev.action === action ? { action, lines: (prev.lines ?? 1) + lines } : { action, lines };
    void paint();
    return;
  }
  // 左键点击：
  // ① 工具调用审批卡片（安全护栏）：仅在提示行按 [y]/[n] 实际渲染列判定批准/拒绝，点正文不误批；
  // ② ask_user 提问面板；
  // ③ 命令联想/@ 提及浮层；
  // ④ 待发送消息区（withinX 守卫）；
  // ⑤ 运行中 delegate 面板（withinX 守卫）；
  // ⑥ 内容行按下建立拖选起点，松开无位移时触发文件链接 / 思考 / token / 工具卡片点击。
  if (e.type === 'down' && e.button === 0 && typeof e.y === 'number') {
    if (hitTestApproval(state, tree.approvalRect, e.y)) {
      if (tree.approvalHintY !== null && e.y === tree.approvalHintY && typeof e.x === 'number' && tree.approvalHintY !== null) {
        const hint = t(state.language, state.approval?.feedbackMode ? 'approval.feedbackHint' : 'approval.hint');
        // 根 paddingX(1) + 审批卡左侧边框与留白 '│ '(2) = 内容起始列 3
        const contentLeft = 3;
        if (!state.approval?.feedbackMode && e.x >= contentLeft && e.x < width - 1) {
          const pos = (token: string): number => {
            const idx = hint.indexOf(token);
            return idx >= 0 ? contentLeft + visualWidth(hint.slice(0, idx)) : -1;
          };
          const yX = pos('[y]');
          const aX = pos('[a]');
          const nX = pos('[n]');
          const dX = pos('[d]');
          if (yX >= 0 && e.x >= yX && (aX < 0 || e.x < aX)) {
            state.approvalResolve?.(true);
          } else if (aX >= 0 && e.x >= aX && (nX < 0 || e.x < nX)) {
            state.approvalResolve?.({ allow: true, remember: true });
          } else if (nX >= 0 && e.x >= nX && (dX < 0 || e.x < dX)) {
            state.approvalResolve?.(false);
          } else if (dX >= 0 && e.x >= dX) {
            if (state.approval) { state.approval.feedbackMode = true; state.approval.feedback = ''; }
          } else if (nX >= 0) {
            // 提示行左侧空位：沿用旧半区语义（[n] 左侧 = 允许本次，右侧 = 拒绝）
            state.approvalResolve?.(e.x < nX);
          }
        }
      }
      void paint();
      return;
    }
    if (state.ask && withinX(tree.askBox)) {
      const rowOpt = tree.askRects.get(e.y);
      if (rowOpt) {
        if (rowOpt.kind === 'opt' && rowOpt.idx !== undefined) {
          if (state.ask.multiple) {
            if (state.ask.selected.has(rowOpt.idx)) state.ask.selected.delete(rowOpt.idx);
            else state.ask.selected.add(rowOpt.idx);
          } else {
            state.ask.selected.clear();
            state.ask.selected.add(rowOpt.idx);
          }
          state.ask.cursor = rowOpt.idx;
        } else if (rowOpt.kind === 'custom') {
          state.ask.cursor = state.ask.options.length;
        } else if (rowOpt.kind === 'confirm') {
          submitAsk(state);
        }
        void paint();
        return;
      }
    }
    const picker = state.cmdSuggest ?? state.mention;
    if (picker && tree.suggestRect && tree.input) {
      const { top, bottom } = tree.suggestRect;
      if (e.y >= top && e.y <= bottom && withinX(tree.suggestBox)) {
        const idx = e.y - top;
        const itemIdx = tree.suggestRowMap[idx];
        const sel = itemIdx !== undefined && itemIdx >= 0 ? picker.items[itemIdx] : undefined;
        if (sel) {
          if (state.cmdSuggest) {
            tree.input.setText(`/${sel} `);
            state.cmdSuggest = null;
          } else if (state.mention) {
            insertMention(tree.input, state.mention, itemIdx);
          }
        }
        void paint();
        return;
      }
    }
    if (state.pending.length > 0 && withinX(tree.queueBox)) {
      const pIdx = tree.pendingRects.get(e.y);
      if (pIdx !== undefined) {
        const text = editPending(state, pIdx);
        if (text !== null) {
          tree.input?.setText(text);
          state.pendingSelected = -1;
        }
        void paint();
        return;
      }
    }
    if (state.delegateRuns.length > 0 && withinX(tree.delegateBox)) {
      const dAct = tree.delegateRects.get(e.y);
      if (dAct) {
        const run = state.delegateRuns[dAct.run];
        if (run) {
          if (dAct.kind === 'toggle') {
            run.expanded = !run.expanded;
          } else if (!run.stopped && !run.stopRequested) {
            run.stopRequested = true;
            run.status = t(state.language, 'delegate.stopping');
            state.stopSubagent?.(run.seq);
          }
        }
        void paint();
        return;
      }
    }
    // 落在对话内容行且无模态覆盖：建立拖选起点（纯点击动作延后到 up 时触发）
    if (
      !state.ask &&
      !state.approval &&
      typeof e.x === 'number' &&
      e.y >= 1 &&
      e.y <= tree.lastRows.length
    ) {
      tree.sel = { aRow: e.y - 1, aCol: Math.max(0, e.x - 1), fRow: e.y - 1, fCol: Math.max(0, e.x - 1) };
    }
  }
}

/**
 * Ctrl+C 按键决策（导出供快照/探针复用同一真实代码路径；startTui 注册）：
 * 输入框有内容 → 清空输入框并返回 'clear'（不退出，shell readline 习惯）；
 * 输入框为空或不存在（单任务模式）→ 返回 'exit'（调用方负责 destroy 退出进程）；
 * 非 Ctrl+C 按键 → null（不消费）。
 */
export function handleCtrlCKey(key: TuiKey, input: TextareaRenderable | null): 'clear' | 'exit' | null {
  if (!(key.ctrl && key.name === 'c')) return null;
  if (input && input.plainText !== '') {
    input.setText('');
    return 'clear';
  }
  return 'exit';
}

/**
 * ask_user 提问面板按键（导出供快照复用同一真实代码路径；startTui 注册）：
 * 竖向勾选列表交互——↑/↓ 移动高亮、**空格勾选/取消**（光标在选项行；自定义行空格 =
 * 输入空格）、**Enter 确认提交**（勾选选项 + 自定义内容）、Backspace 删除自定义末字符、
 * Esc 取消（置 askKeyJustConsumed——interactive 据此跳过取消运行）。
 * 可打印字符进面板**独立的自定义输入缓冲**（ask.custom，不进主输入框——用户要求）；
 * 提交结果含自定义内容。
 */
export function onAskKeyPress(
  key: TuiKey,
  state: TuiState,
  tree: TuiTree,
  paint: () => void
): void {
  const ask = state.ask;
  if (!ask) return;
  const n = key.name ?? '';
  // 多问题工作流：← 上一题（保留草稿），→ 下一题（同 Enter 推进/提交）
  if ((n === 'left' || n === 'right') && ask.questions && ask.questions.length > 1) {
    if (n === 'left') moveAskQuestion(state, -1);
    else submitAsk(state);
    key.preventDefault();
    paint();
    return;
  }
  // ↑/↓：移动高亮光标（0..options.length，末位 = 自定义行）
  if (n === 'up' || n === 'down') {
    ask.cursor = n === 'up' ? Math.max(0, ask.cursor - 1) : Math.min(ask.options.length, ask.cursor + 1);
    key.preventDefault();
    paint();
    return;
  }
  // Enter：确认提交（勾选项 + 自定义内容；无任何选择时不提交）——主输入框不参与
  //（自定义内容在面板独立缓冲里，无需清主输入框——用户要求独立输入）
  if (n === 'return' || n === 'kpenter' || n === 'linefeed') {
    submitAsk(state);
    key.preventDefault();
    paint();
    return;
  }
  // Backspace/Delete：删除自定义输入末字符（独立输入缓冲）
  if (n === 'backspace' || n === 'delete') {
    if (ask.custom.length > 0) ask.custom = [...ask.custom].slice(0, -1).join('');
    key.preventDefault();
    paint();
    return;
  }
  // 空格：光标在选项行 = 勾选/取消（单选互斥）；光标在自定义行 = 输入空格
  if (n === 'space') {
    if (ask.cursor < ask.options.length) {
      if (ask.multiple) {
        if (ask.selected.has(ask.cursor)) ask.selected.delete(ask.cursor);
        else ask.selected.add(ask.cursor);
      } else {
        // 单选：再按空格取消当前勾选（toggle）；否则互斥替换
        if (ask.selected.has(ask.cursor)) ask.selected.delete(ask.cursor);
        else {
          ask.selected.clear();
          ask.selected.add(ask.cursor);
        }
      }
      key.preventDefault();
      paint();
      return;
    }
    ask.custom += ' '; // 自定义行：空格进输入缓冲
    key.preventDefault();
    paint();
    return;
  }
  if (n === 'escape' || n === 'esc') {
    // Esc 记录「已被 ask 消费」：interactive 的 Esc=取消运行分支据此跳过取消
    //（取消提问 ≠ 取消对话——模型收到「用户取消」自行决定继续）
    state.askKeyJustConsumed = true;
    state.askResolve?.(null);
    key.preventDefault();
    paint();
    return;
  }
  // 可打印字符（含粘贴多字符）：进面板独立的自定义输入缓冲（不进主输入框——
  // 用户要求 ask 自带独立输入框）；Ctrl/Meta 组合键不放行不消费
  const seq = key.sequence ?? '';
  if (seq.length > 0 && !/[\u0000-\u001f\u007f-\u009f]/u.test(seq) && !key.ctrl && !key.meta && !key.super && !key.option) {
    ask.custom += seq;
    ask.cursor = ask.options.length;
    paint();
  }
  key.preventDefault(); // 其余控制键也不进入主输入框或自定义文本。
}

/** 当前题已勾选/自定义的答案（按选项顺序 + 自定义文本） */
function currentAskPicked(ask: NonNullable<TuiState['ask']>): { picked: string[]; custom: string } {
  const picked: string[] = [];
  for (const i of [...ask.selected].sort((a, b) => a - b)) picked.push(ask.options[i]!);
  const custom = ask.custom.trim();
  if (custom) picked.push(custom);
  return { picked, custom };
}

/** 把当前题字段切换为 questions[idx]（保留已收集 answers） */
function loadAskQuestion(state: TuiState, idx: number, restoreAnswer?: string[]): void {
  const ask = state.ask;
  if (!ask?.questions) return;
  const q = ask.questions[idx]!;
  ask.index = idx;
  ask.question = q.question;
  ask.options = q.options.map((o) => o.label);
  ask.optionDescriptions = q.options.map((o) => o.description);
  ask.multiple = q.multiple;
  ask.header = q.header;
  ask.selected = new Set();
  ask.custom = '';
  ask.cursor = 0;
  ask.top = 0;
  if (restoreAnswer && restoreAnswer.length) {
    const labelToIdx = new Map(ask.options.map((label, i) => [label, i]));
    const extras: string[] = [];
    for (const item of restoreAnswer) {
      const i = labelToIdx.get(item);
      if (i !== undefined) ask.selected.add(i);
      else extras.push(item);
    }
    if (extras.length) ask.custom = extras.join('、');
  }
}

/**
 * 多问题工作流：切到上一题（先保存当前题草稿）或下一题。
 */
export function moveAskQuestion(state: TuiState, delta: -1 | 1): void {
  const ask = state.ask;
  if (!ask?.questions || ask.questions.length <= 1) return;
  const idx = ask.index ?? 0;
  const nextIdx = idx + delta;
  if (nextIdx < 0 || nextIdx >= ask.questions.length) return;
  const answers = (ask.answers ?? ask.questions.map(() => [])).map((a) => a.slice());
  answers[idx] = currentAskPicked(ask).picked;
  ask.answers = answers;
  loadAskQuestion(state, nextIdx, answers[nextIdx]);
}

/**
 * 组装并提交 ask 面板结果（Enter / 确认行点击共用）：
 *  · 多问题：保存当前题答案；非最后一题推进到下一题（进度 1/N）；最后一题合并 answers 矩阵 resolve。
 *  · 单题（旧版）：勾选选项（按序）+ 自定义内容 → resolve；无任何勾选/内容不提交。
 */
export function submitAsk(state: TuiState): void {
  const ask = state.ask;
  if (!ask) return;
  const { picked, custom } = currentAskPicked(ask);
  if (picked.length === 0 && !ask.batch) return; // 旧单题未选择任何内容 → 不提交
  const questions = ask.questions && (ask.questions.length > 1 || ask.batch) ? ask.questions : null;
  if (questions) {
    const idx = ask.index ?? 0;
    const answers = (ask.answers ?? questions.map(() => [])).map((a) => a.slice());
    answers[idx] = picked;
    ask.answers = answers;
    if (idx < questions.length - 1) {
      loadAskQuestion(state, idx + 1, answers[idx + 1]);
      return;
    }
    state.askResolve?.(buildAskResult(questions, answers));
    return;
  }
  state.askResolve?.({
    choice: picked.join('、'),
    custom: custom.length > 0,
    choices: picked,
  });
}

/**
 * 工具审批卡片按键（安全护栏，导出供测试与 startTui 共用）：
 *  · y = 允许本次；a = 本会话记住（同工具+同摘要自动放行）；n/Enter/Esc = 拒绝；
 *  · d = 拒绝并说明（卡片内独立输入缓冲，Enter 提交 feedback，Esc 返回审批卡）。
 * 无按键时默认拒绝策略保持 fail-safe。
 */
export function onApprovalKeyPress(key: TuiKey, state: TuiState, paint: () => void): void {
  const approval = state.approval;
  if (!approval) return;
  const n = key.name ?? '';
  if (approval.feedbackMode) {
    // 反馈输入模式：全部按键由卡片消费，不进主输入框
    if (n === 'return' || n === 'kpenter' || n === 'linefeed') {
      const fb = (approval.feedback || '').trim();
      state.approvalKeyJustConsumed = true;
      state.approvalResolve?.(fb ? { allow: false, feedback: fb } : false);
      key.preventDefault();
      paint();
      return;
    }
    if (n === 'escape' || n === 'esc') {
      state.approvalKeyJustConsumed = true;
      approval.feedbackMode = false;
      approval.feedback = '';
      key.preventDefault();
      paint();
      return;
    }
    if (n === 'backspace' || n === 'delete') {
      approval.feedback = [...(approval.feedback || '')].slice(0, -1).join('');
      key.preventDefault();
      paint();
      return;
    }
    if (n === 'space') {
      approval.feedback = (approval.feedback || '') + ' ';
      key.preventDefault();
      paint();
      return;
    }
    const seq = key.sequence ?? '';
    if (seq.length > 0 && !/[\u0000-\u001f\u007f-\u009f]/u.test(seq) && !key.ctrl && !key.meta && !key.super && !key.option) {
      approval.feedback = (approval.feedback || '') + seq;
    }
    key.preventDefault();
    paint();
    return;
  }
  if (n === 'y' && !key.ctrl && !key.meta && !key.super) {
    state.approvalResolve?.(true);
  } else if (n === 'a' && !key.ctrl && !key.meta && !key.super) {
    state.approvalResolve?.({ allow: true, remember: true });
  } else if (n === 'd' && !key.ctrl && !key.meta && !key.super) {
    approval.feedbackMode = true;
    approval.feedback = '';
    key.preventDefault();
    paint();
    return;
  } else if (
    n === 'n' ||
    n === 'return' ||
    n === 'kpenter' ||
    n === 'linefeed' ||
    n === 'escape' ||
    n === 'esc'
  ) {
    // Esc 记录「已被审批消费」：interactive 的 Esc=取消运行分支据此跳过取消
    // （拒绝审批 ≠ 取消对话；审批 handler 先于 interactive 订阅执行）
    state.approvalKeyJustConsumed = n === 'escape' || n === 'esc';
    state.approvalResolve?.(false);
  }
  key.preventDefault(); // 消费按键不进入输入框（并行审批串行排队）
  paint();
}

/** 绑定终端 resize 重绘（清空选区并触发重绘；返回取消订阅函数，供 startTui 与测试共用） */
export function bindResizeRepaint(
  renderer: { on(ev: 'resize', cb: () => void): unknown; off(ev: 'resize', cb: () => void): unknown },
  tree: TuiTree,
  paint: () => Promise<void>
): () => void {
  const onResize = (): void => {
    tree.sel = null;
    void paint();
  };
  renderer.on('resize', onResize);
  return () => {
    renderer.off('resize', onResize);
  };
}

/** 创建 TUI 会话：建树 + 首帧，返回 paint/stop/input/onKeyPress/onExit */
export async function startTui(state: TuiState, opts?: { withInput?: boolean }): Promise<TuiSession> {
  // exitOnCtrlC 关闭：Ctrl+C 不再直接退出，由下方 onCtrlC 接管——输入框有内容时
  // 清空输入框（readline 语义），输入框为空/单任务模式才走清理退出
  const renderer = await createCliRenderer({ exitOnCtrlC: false });
  const ctx = renderer as unknown as RenderContext; // CliRenderer 实现了 RenderContext
  // 跟踪 onKeyPress/主题/resize 订阅：stop() 时统一清理，避免订阅泄漏
  const keyUnsubs = new Set<() => void>();
  const exitHandlers = new Set<() => void>();
  let ctrlCExiting = false;
  let destroyed = false;
  let stopped = false; // stop() 后置位：迟到 paint 直接 no-op（必须在早期按键回调前声明，避免 TDZ）
  let tree!: TuiTree;  // mountTree 在主题协商完成后赋值；协商窗口内按键回调须判空
  // 工具审批卡片按键（安全护栏）：仅 y 批准，n/Enter/Esc 安全拒绝。
  // 必须在能力协商（waitForThemeMode）之前注册——实测 OpenTUI 在协商/paint 完成后
  // 才注册的 keypress 全局监听收不到按键（事件派发已与监听注册脱节）
  const onApprovalKey = (key: TuiKey): void => onApprovalKeyPress(key, state, () => void paint());
  const unsubApproval = () => {
    renderer.keyInput.off('keypress', onApprovalKey);
  };
  keyUnsubs.add(unsubApproval);
  renderer.keyInput.on('keypress', onApprovalKey);
  // ask_user 提问面板按键（输入区上方选项）：A-D 字母选对应选项、Esc 取消。
  // 与审批同注册时机（能力协商前）+ preventDefault——运行中输入框保持聚焦，
  // 字母键不拦截会直接打进输入框（自定义输入场景 Enter 提交走 onSubmit 分流）。
  const onAskKey = (key: TuiKey): void => {
    if (!tree) return;
    onAskKeyPress(key, state, tree, () => void paint());
  };
  const unsubAsk = () => {
    renderer.keyInput.off('keypress', onAskKey);
  };
  keyUnsubs.add(unsubAsk);
  renderer.keyInput.on('keypress', onAskKey);
  // Ctrl+C：不直接退出进程（原 exitOnCtrlC 语义改由这里接管）——输入框有内容时
  // 清空输入框（shell readline 习惯，清空后仍可继续输入/发送），输入框为空时：
  // 交互模式通知 onExit 优雅退出（取消运行任务 + exitSession 落盘 + 入口统一 stop）；
  // 单任务模式或二次 Ctrl+C 兜底直接恢复终端并退出进程，避免僵尸进程挂起。
  const onCtrlC = (key: TuiKey): void => {
    // 主题协商完成前 tree 尚未挂载：直接优雅恢复终端退出，避免访问未初始化对象。
    if (!tree) {
      key.preventDefault();
      stopped = true;
      process.nextTick(() => {
        if (!destroyed) {
          destroyed = true;
          try { (renderer as unknown as { destroy(): void }).destroy(); } catch (err) { logCrash('destroy-on-ctrl-c', err); }
        }
        process.exit(0);
      });
      return;
    }
    // 全局命令面板打开时拥有输入权：Ctrl+C 交给 interactive 的 palette 分支消费，
    // 不能在这里清空主输入框草稿或退出进程。
    if (state.palette) return;
    const r = handleCtrlCKey(key, tree.input);
    if (!r) return;
    key.preventDefault(); // 消费按键：不让输入框/其它 handler 处理 ctrl+c
    if (r === 'clear') {
      void paint(); // 清空输入框后重绘（自动增高复位、联想/提及同步隐藏）
      return;
    }
    if (exitHandlers.size > 0 && !ctrlCExiting) {
      ctrlCExiting = true;
      for (const cb of [...exitHandlers]) {
        try {
          cb();
        } catch (err) {
          logCrash('exit-on-ctrl-c', err);
        }
      }
      return;
    }
    stopped = true; // 单任务模式或二次强制 Ctrl+C：直接恢复终端并退出
    const hint = state.restoreHint;
    process.nextTick(() => {
      if (!destroyed) {
        destroyed = true;
        try {
          (renderer as unknown as { destroy(): void }).destroy();
        } catch (err) {
          logCrash('destroy-on-ctrl-c', err);
        }
      }
      if (hint) process.stdout.write(`\n${dim(tf(state.language, 'meta.resumeHint', { hint }))}\n`);
      process.exit(0);
    });
  };
  const unsubCtrlC = () => {
    renderer.keyInput.off('keypress', onCtrlC);
  };
  keyUnsubs.add(unsubCtrlC);
  renderer.keyInput.on('keypress', onCtrlC);
  // 主题检测：OpenTUI 通过 OSC 10/11 查询终端背景色并按亮度推断亮/暗。
  // 结果存 detectedTheme（themeMode=system 时取色用）；超时/不支持保持默认深色。
  try {
    const mode = await renderer.waitForThemeMode(400);
    if (mode === 'light' || mode === 'dark') state.detectedTheme = mode;
  } catch {
    // 主题查询失败 → detectedTheme 保持默认深色
  }
  tree = mountTree(ctx, state, opts);

  // 重绘串行化 + 尾沿合并：OpenTUI 渲染器不允许并发 loop()（原生侧非线程安全，
  // 并发调用是闪退高危候选），而流式节流/按键/滚轮/flush 的 paint 可能重叠。
  // 策略：一帧执行期间到达的新调用只置 paintQueued，当前帧结束后补跑一帧——
  // 保证「先写 scrollIntent 再 paint」的意图一定被补帧消费（否则意图滞留、
  // 滚轮/连按会被静默丢弃）；flush 等待批次排空，避免与 stop 竞争。
  // 单次失败写崩溃日志后继续，不让整个 TUI 拖崩。
  let paintRunning = false;
  let paintQueued = false;
  // stopped 已在早期按键回调前声明；任何迟到的 paint（节流定时器/按键回调）直接 no-op，
  // 不再触碰已销毁的渲染树——否则 repaintTree 在已 destroy 的输入框上设 textColor 会
  // 反复抛「EditBuffer is destroyed」（崩溃日志里 5 连刷的 paint 错误）
  let paintSettled: Promise<void> = Promise.resolve();
  const paint = async (): Promise<void> => {
    if (stopped) return;
    if (paintRunning) {
      paintQueued = true; // 有帧在跑：请求补一帧（消费最新 state），并等当前批次结束
      await paintSettled;
      return;
    }
    paintRunning = true;
    const run = (async () => {
      try {
        do {
          paintQueued = false;
          try {
            repaintTree(ctx, tree, state, opts);
            // 显式画一帧（与测试渲染器 renderOnce 内部一致；CLI 渲染器同样可用）
            await (renderer as unknown as { loop(): Promise<void> }).loop();
          } catch (e) {
            logCrash('paint', e);
          }
        } while (paintQueued); // 执行期间又有请求 → 补一帧，直到无人请求
      } finally {
        paintRunning = false;
      }
    })();
    paintSettled = run.catch(() => {});
    await paintSettled;
  };

  // 鼠标事件：滚轮滚动 + 点击（菜单/联想/待发送/思考/token/卡片），逻辑见 handleTuiMouseEvent
  // （模块级导出函数：快照可复用同一真实代码路径）。在根 Box 上挂处理器（实例属性
  // 遮蔽原型 onMouseEvent 方法，属刻意为之——OpenTUI 把鼠标事件沿渲染树冒泡到根）。
  (tree.root as unknown as { onMouseEvent?: (e: MouseEventLike) => void }).onMouseEvent = (e) => {
    // 本地文件链接点击（对话流行内代码路径）：挂起 TUI（恢复终端/退出 raw mode）→
    // $EDITOR 打开（stdio inherit，用户读完退出）→ 恢复 TUI + 重绘。编辑器启动失败
    // 时在对话流提示（如 $EDITOR 未设置且无 vi）；suspend/resume 异常写崩溃日志不打断
    const openFile = (file: string): void => {
      try {
        renderer.suspend();
      } catch (err) {
        logCrash('suspend-for-editor', err);
      }
      const ok = openInEditor(file);
      if (!ok) {
        pushLine(state, { kind: 'warn', text: tf(state.language, 'meta.editorOpenFailed', { file }) });
      }
      try {
        renderer.resume();
      } catch (err) {
        logCrash('resume-after-editor', err);
      }
      void paint(); // 恢复后整帧重绘（编辑器期间流式内容也一并补上）
    };
    handleTuiMouseEvent(e, tree, state, (ctx as { width?: number }).width ?? 80, paint, { paint }, 1500, openFile);
  };

  await paint();
  // 主题检测可能晚于首帧完成（OSC 查询异步返回）：收到 theme_mode 事件时
  // 更新 detectedTheme 并重绘（repaintTree 每帧按最新主题取色；system 模式自动跟随）
  const onThemeMode = (mode: unknown): void => {
    if (mode === 'light' || mode === 'dark') {
      state.detectedTheme = mode;
      void paint();
    }
  };
  renderer.on('theme_mode', onThemeMode as () => void);
  const unsubTheme = () => {
    renderer.off('theme_mode', onThemeMode as () => void);
  };
  keyUnsubs.add(unsubTheme);
  // 终端尺寸变化时清空陈旧选区并触发整帧重绘（重新折行/重算浮层与命中坐标）
  const unsubResize = bindResizeRepaint(
    renderer as unknown as Parameters<typeof bindResizeRepaint>[0],
    tree,
    paint
  );
  keyUnsubs.add(unsubResize);
  return {
    paint,
    stop: async () => {
      stopped = true; // 先置位：晚到的 paint 不再触碰渲染树（见 paint 顶部守卫）
      for (const unsub of keyUnsubs) unsub();
      keyUnsubs.clear();
      exitHandlers.clear();
      if (destroyed) return;
      destroyed = true;
      renderer.stop();
      // 恢复终端（退出备用屏 + 退出 raw mode）：renderer.stop() 只停渲染循环、不写
      // `?1049l`——/exit 正常退出路径若不 destroy，备用屏残留、退出后的提示画进看不见
      // 的屏幕（pty 实测抓到）。destroy() 才恢复终端（Ctrl+C 路径一直用 destroy 退出）。
      try {
        (renderer as unknown as { destroy(): void }).destroy();
      } catch (err) {
        logCrash('destroy-after-stop', err);
      }
    },
    input: tree.input,
    onKeyPress: (cb) => {
      const handler = (key: TuiKey) => {
        cb(key);
      };
      renderer.keyInput.on('keypress', handler);
      const unsub = () => {
        renderer.keyInput.off('keypress', handler);
      };
      keyUnsubs.add(unsub);
      return () => {
        keyUnsubs.delete(unsub);
        unsub();
      };
    },
    onFocusChange: (cb) => {
      const onFocus = () => cb(true);
      const onBlur = () => cb(false);
      const r = renderer as unknown as {
        on(ev: string, fn: () => void): void;
        off(ev: string, fn: () => void): void;
      };
      r.on('focus', onFocus);
      r.on('blur', onBlur);
      const unsub = () => {
        r.off('focus', onFocus);
        r.off('blur', onBlur);
      };
      keyUnsubs.add(unsub);
      return () => {
        keyUnsubs.delete(unsub);
        unsub();
      };
    },
    onExit: (cb) => {
      exitHandlers.add(cb);
      return () => {
        exitHandlers.delete(cb);
      };
    },
  };
}
