const { tokenRate, sumGeneration, validRateSample, requestGeneration, MIN_RATE_SAMPLE_MS } = globalThis.__omniRates;
/**
 * omni web 前端（vanilla JS，无框架）。
 *
 * 架构：与后端建立 SSE 连接（/api/events），服务器把所有运行事件
 * （thinking / tool / answer / approval / ask / usage …）按会话推送；
 * 前端把事件渲染成消息流。发送消息走 REST（POST /api/...）。
 *
 * 事件类型（与 src/web/output.ts 一一对应）：
 *   ready / status / session.created / user.message / thinking.start
 *   thinking.chunk / thinking.end / tool.start / tool.result
 *   answer.chunk / answer.end / usage / errors / run.end / meta.add
 *   approval.request / approval.resolved / ask.request / ask.resolved
 *   subagent / title / clear
 */
'use strict';

/* 共享 server 按 /w/<id>/ 挂载页面，所有 API 继续沿用相同的协议路径。 */
const workspacePrefix = /^\/w\/[a-f0-9]+(?=\/|$)/.exec(location.pathname)?.[0] || '';
function workspaceUrl(path) { return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') ? workspacePrefix + path : path; }
const fetch = (path, options) => window.fetch(workspaceUrl(path), options);
const desktop = window.omni;
let petWidget = null;
let desktopMode = new URLSearchParams(location.search).get('bot') === '1';
let petChatMode = new URLSearchParams(location.search).get('petChat') === '1';

/* ---------------- 状态 ---------------- */
const state = {
  session: null,        // 当前会话 id
  sessions: [],         // 会话列表
  status: null,         // 服务器状态
  planMode: false,
  language: 'zh',       // 界面语言（设置 → 通用 → 语言：zh / en）
  _langInitialized: false,
  thinkingCollapsed: false, // /thinking 全局折叠/展开思考模块
  _sending: false,          // 发送锁：防止 Enter/Cmd+Enter 重复触发
  _pendingUserText: null,   // 乐观回显去重：doSend 本地已显示用户消息，SSE 重复到达时跳过
  _restoredMidRun: false,   // 刷新/切回时选中的会话正在运行：run.end 后从历史重渲染补齐
  autoFollow: true,         // 消息流自动跟随底部（用户手动上滚后暂停，回底恢复）
  blocks: new Map(),    // blockId -> MessageBlock
  waiters: new Map(),   // interactionId -> { sessionId, type(approval|ask), el }
  inFlight: 0,          // 本轮未完成的请求计数（跑完才印统计行）
  turnTokens: { prompt: 0, completion: 0, cached: 0, costUsd: 0 },
  turnFirstTokenSum: 0, // 本轮首 token 延迟累计（turn-footer 首 token 均值用）
  turnFirstTokenCount: 0,
  turnUsages: [],
  turnLlmMs: 0,         // 本轮 LLM 墙钟累计（turn-footer 当次速率用；对标 TUI turnLlmMs）
  turnGenMs: 0,         // 本轮纯生成耗时累计（turn-footer 当次速率用；对标 TUI turnGenMs）
  sessionFilter: '',
  expandedGroups: new Set(), // 工作区分组展开记忆（'!项目' 前缀 = 强制收起的当前工作区组）
  showArchived: false, // 侧栏是否显示归档会话（默认隐藏；底部「已归档 (N)」切换）
  runningSessions: new Set(), // 运行中的会话 id 集合（唯一真相源）
  _localRunning: new Set(), // 本地刚启动的会话（doSend 设置，status 覆盖前保持；run.end 清除）
  cfgModelName: null,       // 设置 → 模型配置 tab 当前编辑的模型名
  sessionStats: new Map(),  // sessionId -> { turns, steps, llmMs, toolsMs, genMs, cached }
  sessionUsage: new Map(),  // sessionId -> { prompt, completion, total, cached, lastPrompt, costUsd }
  messageQueue: [],     // 旧本地队列（兼容保留；服务端持久队列见 state.inbox）
  inbox: [],            // 服务端持久队列项（当前会话；OpenCode input_inbox 对等，SSE inbox.updated 同步）
  stashItems: [],       // Prompt Stash 列表（GET /api/stash 缓存）
  themes: [],           // 跨端主题目录（GET /api/themes：内置 + themes/*.json 自定义）
  themeName: 'opencode', // 当前命名主题（与 TUI config.theme.name 共享）
  themeListQuery: '',   // Web 主题面板搜索查询
  themePreviewIndex: -1, // 主题面板高亮/预览下标（-1 = 未预览）
  historyLimit: 60,       // 历史渲染消息数上限（长会话分页，防 DOM 爆炸；“加载更多”累加）
  historyCache: null,     // 当前会话完整历史缓存 { id, data }（分页重绘不重复请求）
  draftCwd: null,         // 新建会话草稿的工作目录（不切全局工作区；发送时显式传给 POST /api/sessions）
  steerText: null,      // 运行中 Cmd+Enter 打断消息（仅当前会话，优先于 queue）
  delegateRuns: [],     // 运行中 delegate 子代理（输入框上方面板；{seq,title,status,stopped,stopRequested,expanded,items,dropped}）
  attachments: [],      // 输入区附件（+ 按钮/拖拽采集；{ id, kind: image|text|path, name, size, dataUrl?, content? }）
  notifications: [],    // 通知中心（分类/未读；{ id, category, sessionId, sessionTitle, text, ts, read, refId? }）
  systemNotifications: false, // 系统级桌面通知（浏览器 Notification API；localStorage 持久化 + 需授权）
  notifSeq: 0,          // 通知递增 id
  notifFilter: 'all',   // 通知中心当前分类过滤
};

/* ---------------- 工具 ---------------- */
function $(sel, root = document) { return root.querySelector(sel); }
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
function api(path, opts) {
  return fetch(path, opts).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
    return data;
  });
}
/** 异步按钮防重入：执行中禁用按钮，结束后恢复 */
async function withBusy(btn, fn) {
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  try { return await fn(); }
  finally { if (btn) btn.disabled = false; }
}
/** 紧凑 bot 模式下打开弹窗/卡片/浮层前先展开窗口，防止被 120px 紧凑窗裁切 */
function ensureBotExpanded() {
  if (desktopMode && document.body.classList.contains('omni-bot-compact')) {
    applyDesktopCompact(false);
    desktop?.expandBotWindow?.();
  }
}
/** 事件总线（SSE 回调与 DOM 更新解耦；on 返回退订函数） */
function EventEmitter() {
  const handlers = {};
  return {
    on(e, fn) {
      (handlers[e] = handlers[e] || []).push(fn);
      return () => { if (handlers[e]) handlers[e] = handlers[e].filter((h) => h !== fn); };
    },
    off(e, fn) { if (handlers[e]) handlers[e] = handlers[e].filter((h) => h !== fn); },
    emit(e, data) { (handlers[e] || []).slice().forEach((fn) => fn(data)); },
  };
}
const bus = new EventEmitter();

/* ---------------- i18n（设置 → 通用 → 语言：中文 / English） ---------------- */
const I18N_ZH = {
  // 侧栏
  'sidebar.new': '新会话',
  'sidebar.section': '工作区',
  'sidebar.search': '搜索会话',
  'sidebar.addWorkspace': '添加工作区（浏览…）',
  'sidebar.settings': '设置',
  'sidebar.collapse': '收起侧栏',
  'sidebar.openNav': '打开导航',
  // header
  'header.sessionActions': '会话操作（分叉/导出/检查点…）',
  'header.details': '打开详情',
  'header.closeDetails': '关闭详情',
  'header.chatTab': '对话',
  // hero
  'hero.tagline': 'omni',
  'hero.preview': '预览版',
  'hero.workspace': '当前工作区',
  // composer
  'composer.attach': '选择文件/图片',
  'composer.permission': '权限设置',
  'composer.plan': '计划',
  'composer.settings': '运行设置',
  'composer.model': '切换模型与思考级别',
  'composer.send': '发送消息',
  'composer.stop': '停止当前任务',
  'composer.input': '随心输入',
  'composer.project': '切换项目',
  'composer.location': '工作位置',
  'composer.branch': '切换分支',
  'composer.newChat': '输入消息开始新对话',
  'composer.running': '运行中 · Enter 排队 · ⌘/Ctrl+Enter 打断',
  'composer.runningQueued': '运行中 · ⏳ 排队 {n} 条 · Enter 排队 · ⌘/Ctrl+Enter 打断',
  'composer.queued': '⏳ 排队中（{n}）',
  'composer.chooseSession': '选择或新建会话',
  'composer.deepThink': '深度思考',
  'composer.deepThinkTip': '先思考后回答，解决推理问题',
  'composer.webSearch': '智能搜索',
  'composer.webSearchTip': '按需搜索网页',
  // 消息操作
  'msg.copy': '复制',
  'msg.continue': '继续生成',
  'msg.rewrite': '重新编写',
  'msg.retry': '重试',
  'msg.edit': '编辑消息',
  'msg.regenerate': '重新生成',
  'msg.versions': '消息版本',
  'msg.prevVersion': '上一个版本',
  'msg.nextVersion': '下一个版本',
  'msg.cancel': '取消',
  'msg.send': '发送',
  // 通知（右上角 Alert notification）
  'notify.copied': '已复制',
  'notify.copyFailed': '复制失败',
  'notify.modelSwitched': '已切换到 {model}',
  'notify.saved': '✓ 已保存',
  // 通知中心（分类 / 未读；OpenCode attention/session-tabs unread 对等）
  'notif.title': '通知中心',
  'notif.desc': '按分类保留会话完成、审批、提问、错误与后台子代理通知；未读项在侧栏会话行与铃铛上标记，点击通知跳转会话并标为已读。',
  'notif.empty': '暂无通知',
  'notif.noneMatch': '该分类暂无通知',
  'notif.markAll': '全部已读',
  'notif.clearRead': '清除已读',
  'notif.allRead': '已全部标为已读（{n} 条）',
  'notif.cleared': '已清除已读通知',
  'notif.unread': '{n} 条未读',
  'notif.cat.all': '全部',
  'notif.cat.permission': '审批',
  'notif.cat.question': '提问',
  'notif.cat.done': '完成',
  'notif.cat.error': '错误',
  'notif.cat.subagent': '子代理',
  'notif.cat.info': '信息',
  'notif.permissionText': '需要审批：{tool} · {summary}',
  'notif.questionText': '等待回答：{question}',
  'notif.doneText': '任务完成',
  'notif.errorText': '请求失败：{msg}',
  'notif.subagentDone': '后台子代理「{name}」完成',
  'notif.subagentFailed': '后台子代理「{name}」失败',
  'notif.mcpGap': 'MCP 事件流出现缺口：{server}/{event}（可能丢失事件）',
  'notif.sessionLabel': '会话：{name}',
  // 附件
  'attach.remove': '移除附件',
  'attach.imageTooLarge': '⚠ 图片超过 4MB 上限，已跳过：{name}',
  'attach.modelNoImage': '当前模型不支持图片，附件已保留；请切换支持图片的模型后发送：{name}',
  'attach.truncated': '（已截断，可用 read_file 定向读取）',
  'attach.running': '⚠ 运行中无法附带附件，请等待当前回复完成',
  'attach.image': '图片',
  'attach.path': '路径',
  // 权限
  'perm.full': '完全访问',
  'perm.safe': '帮我批准',
  'perm.ask': '请求批准',
  'perm.read': '只读',
  'perm.readDesc': '仅允许读取文件和浏览目录，不能写入或执行命令',
  'perm.head': '应如何批准操作？',
  'perm.more': '了解更多',
  'perm.askDesc': '编辑外部文件和使用互联网时始终询问',
  'perm.safeDesc': '仅对检测到的风险操作请求批准',
  'perm.fullDesc': '可不受限制地访问互联网和你电脑上的任何文件',
  'perm.fullTitle': '完全访问权限',
  // 审批 / 提问
  'approval.head': '⚠ 需要审批',
  'approval.allow': '允许执行',
  'approval.deny': '拒绝',
  'approval.allowed': '✓ 已允许',
  'approval.denied': '✗ 已拒绝',
  'approval.fromSession': '· 来自会话「{name}」',
  'ask.head': '? 向用户提问',
  'ask.cancel': '取消',
  'ask.confirm': '确认',
  'ask.customPlaceholder': '自定义输入（可选）',
  'ask.userChoice': '（用户选择：{choices}）',
  'ask.userCancelled': '（用户取消）',
  'approval.remember': '本会话记住',
  'approval.denyFeedback': '拒绝并说明…',
  'approval.feedbackPlaceholder': '告诉 Omni 应该怎么做（空 = 直接拒绝）',
  'approval.feedbackSend': '提交拒绝说明',
  'approval.allowedSession': '✓ 已允许（本会话记住）',
  'approval.deniedFeedback': '✗ 已拒绝并说明：{feedback}',
  'ask.progress': '问题 {n}/{total}',
  'ask.next': '下一题',
  'ask.back': '上一题',
  'ask.unanswered': '未作答',
  'ask.userChoiceMulti': '（用户回答：{answers}）',
  // 思考 / 工具（DeepSeek 对等标题：正在思考 / 已思考（用时 N 秒）/ 已停止）
  'thinking.running': 'thinking · {dur}',
  'thinking.done': 'thinking · {n} 字符 · {dur}',
  'thinking.collapsed': 'thinking · {dur}',
  'thinking.deep.running': '正在思考',
  'thinking.deep.done': '已思考（用时 {n} 秒）',
  'thinking.deep.doneOne': '已思考（用时 1 秒）',
  'thinking.deep.stopped': '已停止',
  'tool.running': '执行中',
  'tool.failed': '失败',
  'tool.ok': '完成',
  'tool.noOutput': '（无输出）',
  'tool.nchars': '{n} 字符',
  // DeepSeek 对等：搜索来源摘要/面板
  'search.result': '搜索结果',
  'search.panelLabel': '搜索结果',
  'search.readPage': '已阅读 1 个网页',
  'search.readPages': '已阅读 {n} 个网页',
  'search.fetchedPage': '已阅读网页',
  'search.noSources': '无可展示来源',
  'search.noResults': '未找到相关结果',
  'search.failed': '搜索失败',
  'search.failedFetch': '抓取失败',
  'search.deepOne': '搜索到 1 个网页',
  'search.deepPages': '搜索到 {n} 个网页',
  'search.deepNoResults': '未搜索到合适内容',
  'search.deepFailed': '联网搜索暂不可用',
  'timeline.thinking': '正在思考',
  'timeline.done': '已思考（用时 {n} 秒）',
  'timeline.doneOne': '已思考（用时 1 秒）',
  'timeline.stopped': '已停止',
  'timeline.searching': '正在搜索',
  'timeline.browsing': '正在浏览网页',
  'timeline.searchingQuery': '正在搜索「{q}」',
  'timeline.deepSearching': '正在搜索',
  'timeline.openingUrl': '正在打开网页 {url}',
  'timeline.openFailed': '浏览失败',
  'timeline.onePage': '浏览 1 个页面',
  'timeline.pages': '浏览 {n} 个页面',
  'timeline.viewAllPages': '查看全部 {n} 个页面',
  'timeline.findIntro': '查找关键词',
  'timeline.finding': '正在查找关键词',
  'timeline.findFailed': '查找失败',
  'timeline.readLinkFailed': '阅读链接失败',
  'timeline.thinkingSwitch': '思考过程',
  'timeline.readingLink': '正在阅读链接',
  'timeline.imageSearching': '图像搜索中...',
  'export.title': '导出会话',
  'export.format': '格式',
  'export.location': '位置',
  'export.markdown': 'Markdown',
  'export.json': 'JSON',
  'export.project': '项目目录',
  'export.temp': '临时目录',
  'export.options': '选项',
  'export.thinking': '思考',
  'export.tools': '工具',
  'export.sanitize': '脱敏',
  'export.include': '包含',
  'export.exclude': '排除',
  'export.on': '开启',
  'export.off': '关闭',
  'export.copy': '复制',
  'export.save': '保存到文件',
  'export.copied': '已复制到剪贴板',
  'export.saved': '已保存到',
  'export.resultTitle': '会话已导出',
  'export.copyPath': '复制路径',
  'export.pathCopied': '已复制',
  'export.failed': '导出失败：{msg}',
  'export.hint': '↑↓ 选择 · ←→/空格 切换 · Enter 保存 · C 复制',
  'export.close': '关闭',
  'fork.title': '分叉会话',
  'fork.full': '完整会话',
  'fork.pending': '正在分叉…',
  'fork.done': '已分叉新会话',
  'fork.empty': '该会话还没有可用的用户消息',
  'fork.fromMessage': '从此消息分叉',
  'fork.attachments': '（{n} 个附件）',
  'msg.fork': '从此消息分叉',
  // 子代理
  'subagent.running': '运行中',
  'subagent.thinking': '思考中',
  'subagent.stopped': '已停止',
  // 命令面板 / meta
  'cmd.title': '命令输出',
  'cmd.executed': '命令已执行。',
  'cmd.loading': '执行中…',
  'cmd.failed': '✗ 命令执行失败：{msg}',
  'cmd.none': '命令执行完成（无输出）',
  'cmd.custom': '自定义命令',
  'send.failed': '✗ 发送失败：{msg}',
  'session.new': '新会话',
  'session.newStarted': '已新建会话（旧会话保留在列表）',
  'session.title': '会话',
  'session.timeToday': '今天',
  'session.timeYesterday': '昨天',
  'session.time7days': '7 天内',
  'session.time30days': '30 天内',
  'empty.sessions': '暂无会话',
  'empty.searchSessions': '没有匹配的会话',
  'pet.settings': '宠物',
  'pet.settingsTitle': '桌宠设置',
  'pet.paneTitle': '宠物',
  'pet.paneSub': '宠物跟随任务，陪你一起工作。默认关闭，开启后在对话页显示。',
  'pet.showWeb': '在对话页显示宠物',
  'pet.showWebDesc': '开启后在 Web 对话页右上角显示桌面伙伴。',
  'pet.skin': '宠物形象',
  'pet.skinDesc': '选择内置猫狗形象，或切换到下方导入的自定义形象。',
  'pet.deleteSkin': '删除此形象',
  'pet.confirmDelete': '删除自定义宠物形象「{name}」？此操作不可撤销。',
  'pet.importTitle': '导入自定义形象',
  'pet.importDesc': '导入透明 PNG/WebP：1536×1872 或 1536×2288，最多 20 MiB。v2 形象支持空闲时看向鼠标。',
  'pet.importBtn': '导入形象…',
  'pet.errSize': '图像不能超过 20 MiB',
  'pet.errDimensions': '图像尺寸不符合宠物网格（需 1536×1872 或 1536×2288）',
  'pet.desktopTitle': '独立桌面宠物窗口',
  'pet.desktopDesc': '在桌面悬浮显示独立的 Omni 宠物窗口，可跨屏拖动。',
  'history.more': '显示更早 {n} 条（{t} 轮）',
  // 设置面板（tab 与字段）
  'settings.general': '通用',
  'settings.theme': '主题',
  'settings.model': '模型',
  'settings.workspace': '工作区',
  'settings.apikey': '模型配置',
  'settings.about': '关于',
  'settings.account': '账号',
  'settings.logout': '退出登录',
  'settings.generalSub': '会话运行的基础行为。',
  'settings.themeSub': '界面配色方案，选择后立即生效并保存。',
  'settings.modelSub': '切换对话使用的模型与思考深度。',
  'settings.workspaceSub': '智能体读写文件、执行命令所用的根目录。',
  'settings.apikeySub': '配置模型的端点、密钥、推理级别与上下文长度。支持 providers 分组（一个端点对应多个模型），与 omni.json 的 providers 字段一致，保存后写入全局配置文件。',
  'settings.aboutSub': '',
  'settings.mcp': 'MCP 服务',
  'settings.mcpSub': '外部工具服务器（本地命令 / 远端 HTTP）。增删写入全局配置并即时生效；未连接的服务器可重连。',
  'settings.skills': '技能',
  'settings.skillsSub': '模型按需加载的技能（SKILL.md）。新建写入项目 .agents/skills，刷新后即时发现；网络检索安装仍走 /skill find|add。',
  'settings.plugins': '插件',
  'settings.pluginsSub': '插件 = plugin.json 清单（skills/agents/hooks/mcpServers）。安装即启用；hooks/MCP 会执行命令，请只安装可信来源。',
  'settings.history': '数据',
  'settings.historySub': '导出全部会话为 ZIP（兼容 DeepSeek chat-demo 历史格式），或从 ZIP 导入并覆盖当前全部历史。',
  'backup.exportTitle': '导出历史',
  'backup.exportDesc': '下载 omni_data-日期.zip（manifest + 会话 JSON + 索引）；不包含 API Key 与设置。',
  'backup.export': '导出 ZIP',
  'backup.exported': '历史已导出',
  'backup.exportFailed': '导出失败：{msg}',
  'backup.importTitle': '导入历史',
  'backup.importDesc': '选择 DeepSeek / Omni 历史 ZIP；校验通过后覆盖当前全部会话，失败保留原历史。',
  'backup.import': '导入 ZIP',
  'backup.confirmImport': '导入将覆盖当前全部会话历史，且不可撤销，继续吗？',
  'backup.imported': '已导入 {n} 个会话',
  'backup.importFailed': '导入失败：{msg}',
  'settings.autoReview': 'AI 自动审批',
  'settings.autoReviewDesc': '需要审批的操作先经模型审阅（approve 放行 / deny 拒绝），失败回退人工审批；不改变权限与沙箱边界。',
  'settings.autoReviewShort': '自动审阅',
  'settings.showCost': '成本展示',
  'settings.showCostDesc': '在状态行与回合统计显示 token 成本估算；关闭只隐藏显示，用量照常累计。',
  'settings.showCostShort': '显示成本',
  'settings.systemNotify': '系统通知',
  'settings.systemNotifyDesc': '页面在后台时用桌面/浏览器系统通知提醒完成、审批、提问与错误（首次开启需授权；前台仍只显示应用内通知）。',
  'notif.systemDenied': '系统通知权限被拒绝，请在浏览器站点设置中允许通知',
  'notif.systemUnsupported': '当前环境不支持系统通知',
  'notif.systemEnabled': '系统通知已开启',
  'notif.systemDisabled': '系统通知已关闭',
  'plugin.refresh': '刷新',
  'plugin.empty': '未安装插件（下方输入本地路径或 git URL 安装）',
  'plugin.installTitle': '安装插件',
  'plugin.installDesc': '本地路径或 git URL；安装到 ~/.config/omni/plugins 并写入全局配置 plugins。',
  'plugin.install': '安装',
  'plugin.enabled': '已启用',
  'plugin.disabled': '已停用',
  'plugin.enable': '启用',
  'plugin.disable': '停用',
  'plugin.remove': '删除',
  'plugin.count': '{n} 个插件',
  'plugin.installConfirm': '安装并启用「{src}」？hooks/MCP 会执行命令，请确认来源可信。',
  'plugin.removeConfirm': '删除插件「{name}」？（目录 + 启用清单）',
  'plugin.installed': '插件「{name}」已安装并启用',
  'plugin.removed': '插件「{name}」已删除',
  'plugin.hooks': 'hooks：{list}',
  'plugin.mcp': 'MCP：{list}',
  'mcp.reconnect': '重连',
  'mcp.empty': '还没有 MCP 服务器——下方添加，或输入区 /mcp add',
  'mcp.addTitle': '添加服务器',
  'mcp.addHint': '同 /mcp add 语法：命令 [参数]，或 --url <http> [--approval <mode>]。',
  'mcp.namePh': '服务器名',
  'mcp.cmdPh': '命令 [参数] 或 --url <http>',
  'mcp.add': '添加',
  'mcp.approval': '审批模式',
  'mcp.enabledPh': '工具白名单（逗号分隔，空=全部）',
  'mcp.disabledPh': '工具黑名单（逗号分隔）',
  'mcp.installTitle': '从 Registry 安装',
  'mcp.installPh': 'registry id',
  'mcp.install': '安装',
  'mcp.login': '登录',
  'mcp.delete': '删除',
  'mcp.tools': '工具',
  'mcp.resources': '资源',
  'mcp.prompts': '提示词',
  'mcp.unconnected': '未连接',
  'mcp.stdio': '本地命令',
  'mcp.http': '远端 HTTP',
  'mcp.confirmDelete': '确定删除 MCP 服务器「{name}」？',
  'mcp.count': '{n} 个服务器',
  'mcp.reconnected': '已重连（当前 {n} 个工具）',
  'skill.refresh': '刷新',
  'skill.empty': '未发现技能——下方新建，或 /skill find 检索安装',
  'skill.createTitle': '新建技能',
  'skill.namePh': '技能名（小写字母/数字/连字符）',
  'skill.descPh': '一句话描述（模型据此选用）',
  'skill.create': '新建',
  'skill.show': '查看',
  'skill.delete': '删除',
  'skill.confirmDelete': '确定删除技能「{name}」？',
  'skill.findTitle': '从 Registry 检索安装',
  'skill.findPh': '关键词（如 code-review）',
  'skill.find': '检索',
  'skill.global': '全局',
  'skill.manual': '仅手动',
  'skill.subagent': '子代理',
  'skill.count': '{n} 个技能',
  'settings.permission': '权限级别',
  'settings.permissionDesc': '控制执行命令前的确认策略：safe 在危险操作前询问，ask 全部询问，read 仅只读。',
  'settings.permSafe': 'safe · 危险操作询问',
  'settings.permFull': 'full · 全量直通',
  'settings.permAsk': 'ask · 全部询问',
  'settings.permRead': 'read · 只读',
  'settings.plan': '计划模式',
  'settings.planDesc': '只调研并输出实施计划，不直接修改文件。',
  'settings.lang': '语言',
  'settings.langDesc': '界面显示语言，保存后立即生效。',
  'settings.concurrency': '并行会话上限',
  'settings.concurrencyDesc': '允许同时运行的会话数量（1-16），超过上限时新消息排队等待。',
  // providers（一个端点配置多个模型）
  'provider.ungrouped': '未分组',
  'provider.new': '+ 新建 provider',
  'provider.empty': '还没有 provider——点「+ 新建 provider」添加',
  'provider.baseURL': '端点（baseURL）',
  'provider.baseURLDesc': 'OpenAI 兼容 API 地址，如 https://api.deepseek.com/v1。',
  'provider.apiKey': 'API Key',
  'provider.apiKeyDesc': '密钥以掩码显示；点击右侧眼睛可查看明文。',
  'provider.eye': '显示/隐藏 API Key',
  'provider.fetch': '获取模型列表',
  'provider.save': '保存',
  'provider.delete': '删除',
  'provider.userAgent': 'User-Agent',
  'provider.userAgentDesc': '部分网关需要自定义 User-Agent 绕过 WAF。',
  'provider.headers': '自定义请求头',
  'provider.headersPh': 'x-opencode-session: {sessionId}',
  'provider.headersDesc': '每行一个「名称: 值」；值支持 {sessionId} 占位符（解析为当前会话 id）。OpenCode Go 等网关要求 x-opencode-session。',
  'provider.models': '模型列表',
  'provider.modelsCount': '{n} 个模型',
  'provider.enableHint': '启用该模型',
  'provider.disableHint': '停用该模型（移除配置）',
  'provider.editHint': '点击行打开编辑（上下文/思考级别等）',
  'provider.editTitle': '编辑模型',
  'provider.autoFetchFail': '自动获取模型列表失败——可点「刷新模型列表」重试',
  'provider.addPlaceholder': '自定义模型名',
  'provider.searchProvider': '搜索 provider…',
  'provider.searchModel': '搜索模型…',
  'provider.noMatch': '无匹配',
  'provider.fromModelsDev': '来自 models.dev',
  'provider.colName': '模型名',
  'provider.colApiModel': 'apiModel',
  'provider.colDefault': '默认',
  'provider.colEffort': '思考级别',
  'provider.colContext': 'context',
  'provider.colOps': '操作',
  'provider.addModel': '添加',
  'provider.setDefault': '设为默认',
  'provider.edit': '编辑',
  'provider.removeModel': '删除模型',
  'provider.removeConfirm': '确定删除模型「{name}」？',
  'provider.removeProviderConfirm': '确定删除 provider「{name}」及其全部模型？',
  'provider.namePlaceholder': 'provider 名称（如 bigmodel）',
  'provider.inherit': '继承端点',
  'provider.override': '覆盖端点',
  'provider.migrate': '迁移到 provider',
  'provider.migrateHint': '该模型与 provider「{p}」端点相同，可合并到分组',
  'provider.migrateDone': '已迁移',
  'provider.fetched': '获取到 {n} 个模型，勾选后添加',
  'provider.addSelected': '添加选中',
  'provider.fetchFail': '获取失败',
  'provider.fetchEmpty': '未获取到模型——检查 baseURL / API Key 是否正确。',
  'provider.fetching': '获取中…',
  'provider.selectHint': '勾选要启用的模型',
  'provider.saved': '✓ 已保存',
  'provider.defaultSet': '已设为默认',
  'provider.needDefault': '请先设置其它默认模型',
  'provider.noBaseURL': '请先填写 baseURL',
  'provider.refresh': '刷新模型列表',
  'provider.catalogBadge': '目录',
  'provider.catalogCount': '+{n} 目录',
  'provider.add': '添加',
  'provider.addHint': '添加到组内模型',
  'provider.emptyModels': '该分组还没有模型——点「获取模型列表」或直接输入模型名添加',
  'provider.emptyModelsFetch': '该分组还没有模型——点「获取模型列表」勾选启用',
  'provider.newName': '新建 provider 名称',
  // 模型列表表单字段 + 错误提示（本地化）
  'provider.fldBaseURL': 'baseURL',
  'provider.fldApiKey': 'API Key',
  'provider.fldEfforts': '思考级别选项',
  'provider.fldEffort': '当前级别',
  'provider.fldContext': '上下文长度',
  'provider.fldApiModel': 'apiModel',
  'provider.fldDisplay': '显示名',
  'provider.defaultBadge': '默认',
  'provider.errSave': '保存失败：{msg}',
  'provider.errDelete': '删除失败：{msg}',
  'provider.errAdd': '添加失败：{msg}',
  'provider.errMigrate': '迁移失败：{msg}',
  'provider.errSetDefault': '设为默认失败：{msg}',
  'provider.errFetch': '获取失败：{msg}',
  'settings.themeName': '界面主题',
  'settings.themeDesc': '亮色 / 暗色 / 跟随系统（跟随系统时随操作系统深浅色自动切换）。',
  'settings.themeNamed': '命名主题',
  'settings.themeNamedDesc': '与 TUI 共享主题目录（内置 + themes/*.json 自定义）；搜索/方向键高亮即预览，Enter 或点击保存，Esc 还原。',
  'settings.themeSearch': '搜索主题…',
  'theme.custom': '自定义',
  'theme.project': '项目',
  'settings.statusbar': '状态栏',
  'settings.statusbarSub': '选择显示在输入区域下方的统计字段（同 CLI/TUI 底部统计行）。',
  'statusbar.speed': '首 token / 速率',
  'statusbar.cache': '缓存命中',
  'statusbar.tokens': '输入 / 输出 token',
  'statusbar.context': '上下文',
  'settings.themeLight': '亮色',
  'settings.themeDark': '暗色',
  'settings.themeSystem': '跟随系统',
  'settings.modelName': '模型',
  'settings.modelDesc': '切换对话使用的模型与思考深度。',
  'settings.cwd': '当前目录',
  'settings.browse': '切换…',
  'settings.cfgModel': '配置的模型',
  'settings.cfgModelDesc': '选择要编辑的模型，切换后下方字段同步为该模型的配置。',
  'settings.baseURL': '端点（baseURL）',
  'settings.baseURLDesc': 'OpenAI 兼容 API 地址，如 https://api.deepseek.com/v1。',
  'settings.apiKey': 'API Key',
  'settings.apiKeyDesc': '留空表示沿用配置文件中已保存的密钥。',
  'settings.save': '保存',
  'settings.saved': '✓ 已保存到配置文件',
  'settings.variants': '思考级别选项（variants）',
  'settings.variantsDesc': '逗号分隔，如 low,medium,high,xhigh,max；模型只支持这些级别，留空继承全局。',
  'settings.effortCurrent': '当前思考级别',
  'settings.effortCurrentDesc': '默认使用哪一个级别。',
  'settings.context': '上下文长度（context）',
  'settings.contextDesc': '模型的上下文窗口大小（token 数），如 128000。',
  'settings.version': '版本',
  'settings.server': '服务地址',
  'settings.tools': '可用工具',
  'settings.toolsCount': '{n} 个工具',
  // 快捷键
  'settings.shortcuts': '快捷键',
  'settings.shortcutsSub': '查看并自定义所有键盘快捷键：点击「录制」按下组合键绑定，Backspace 清除，Esc 取消；冲突自动检测。',
  'shortcut.groupSessions': '会话',
  'shortcut.groupView': '视图',
  'shortcut.groupClipboard': '剪贴板',
  'shortcut.groupModel': '模型',
  'shortcut.groupPermission': '权限',
  'shortcut.groupSystem': '系统',
  'shortcut.groupCommands': '命令',
  'shortcut.record': '录制',
  'shortcut.recording': '请按下组合键…',
  'shortcut.enabled': '启用',
  'shortcut.disabled': '已禁用',
  'shortcut.unbound': '未绑定',
  'shortcut.conflict': '冲突：{combo} 已绑定到「{label}」',
  'shortcut.restore': '恢复默认',
  'shortcut.restoreConfirm': '恢复全部默认快捷键？',
  'shortcut.cheatsheetTitle': '快捷键速查表',
  'shortcut.cheatsheetHint': '可在 设置 → 快捷键 重新绑定',
  'shortcut.switchTitle': '搜索一切',
  'shortcut.switchSub': '会话 · 命令 · 文件 · 设置',
  'shortcut.switchPlaceholder': '搜索会话、命令、文件或设置… 无匹配时 Enter 新建',
  'shortcut.switchEmpty': '无匹配结果 · Enter 新建会话并发送',
  'shortcut.switchHintNav': '选择',
  'shortcut.switchHintEnter': '执行 / 无匹配新建',
  'shortcut.switchHintArgs': '需参数命令会预填',
  'shortcut.switchHintEsc': '关闭',
  'shortcut.newSession': '新建会话',
  'shortcut.newSessionDesc': '创建新会话（运行中也可用，不打断当前任务）',
  'shortcut.sessionSwitch': '搜索一切',
  'shortcut.sessionSwitchDesc': '打开统一搜索面板：会话、斜杠命令、文件、设置；无匹配时 Enter 新建会话',
  'palette.groupSessions': '会话',
  'palette.groupCommands': '命令',
  'palette.groupRecommended': '推荐命令',
  'palette.groupFiles': '文件',
  'palette.groupSettings': '设置',
  'palette.loadingFiles': '正在搜索文件…',
  'palette.fileSearchFailed': '文件搜索失败',
  'palette.noResults': '无匹配结果',
  'palette.noResultsCreate': '无匹配结果 · Enter 新建会话并发送「{q}」',
  'palette.noData': '暂无可搜索内容',
  'palette.current': '当前',
  'palette.kindSession': '会话',
  'palette.kindCommand': '命令',
  'palette.kindFile': '文件',
  'palette.kindDir': '目录',
  'palette.kindSetting': '设置',
  'palette.needsArg': '预填参数',
  'palette.resultsLabel': '搜索结果',
  'palette.noReply': '没有可复制的回复',
  'palette.noCwd': '当前工作目录不可用',
  'palette.noRunning': '当前没有正在运行的任务',
  'palette.stopped': '已停止当前任务',
  'palette.aboutDesc': '版本、服务地址、账号与可用工具',
  'shortcut.sessionActions': '会话操作菜单',
  'shortcut.sessionActionsDesc': '分叉 / 导出 / 检查点 / 重命名 / 删除',
  'shortcut.stopTask': '停止当前任务',
  'shortcut.stopTaskDesc': '中断正在运行的 agent 回合',
  'shortcut.toggleSidebar': '切换侧边栏',
  'shortcut.toggleSidebarDesc': '展开 / 收起左侧会话栏（桌面布局）',
  'shortcut.focusSearch': '聚焦会话搜索',
  'shortcut.focusSearchDesc': '聚焦侧栏会话搜索框（焦点不在输入框时）',
  'shortcut.cycleTheme': '切换明暗主题',
  'shortcut.cycleThemeDesc': '亮色 → 暗色 → 跟随系统 循环',
  'shortcut.fullscreen': '全屏切换',
  'shortcut.fullscreenDesc': '进入 / 退出浏览器全屏',
  'shortcut.scrollTop': '滚动到顶部',
  'shortcut.scrollTopDesc': '消息区滚动到顶部',
  'shortcut.scrollBottom': '滚动到底部',
  'shortcut.scrollBottomDesc': '消息区滚动到底部',
  'shortcut.copyLastReply': '复制最后回复',
  'shortcut.copyLastReplyDesc': '复制最后一条助手回复到剪贴板',
  'shortcut.copyTitle': '复制会话标题',
  'shortcut.copyTitleDesc': '复制当前会话标题到剪贴板',
  'shortcut.copyId': '复制会话 ID',
  'shortcut.copyIdDesc': '复制当前会话 ID 到剪贴板',
  'shortcut.openModelPanel': '打开模型面板',
  'shortcut.openModelPanelDesc': '切换模型与思考级别面板',
  'shortcut.cyclePermission': '循环切换权限',
  'shortcut.cyclePermissionDesc': '只读 → 请求批准 → 帮我批准 → 完全访问（静默）',
  'shortcut.openSettings': '打开设置',
  'shortcut.openSettingsDesc': '打开设置弹窗',
  'shortcut.cheatsheet': '快捷键速查表',
  'shortcut.cheatsheetDesc': '查看全部快捷键与当前绑定',
  'shortcut.planMode': '切换计划模式',
  'shortcut.planModeDesc': '只读调研模式开关',
  'shortcut.searchPlaceholder': '搜索功能或快捷键…（点击条目可到设置里重新绑定）',
  'shortcut.jumpToSettings': '点击在 设置 → 快捷键 中重新绑定',
  'shortcut.noMatch': '没有匹配「{q}」的快捷键——试试功能名、分组或键位（如 ⌘K）',
  // 模态框
  'modal.rewindTitle': '会话检查点（/rewind）',
  'modal.rewindSub': '每轮对话自动快照；三模式回滚：仅代码 / 仅对话 / 代码+对话。列表附与当前工作区的差异。',
  'settings.language': '界面语言',
  'settings.languageDesc': '设置 → 通用 → 语言 中切换（中文 / English），保存后立即生效。',
  'modal.dirTitle': '选择工作目录',
  'modal.up': '上级',
  'modal.cancel': '取消',
  'modal.select': '选择此目录',
  'modal.close': '关闭',
  // 工作区 / 会话（侧栏 chrome + 操作菜单）
  'ws.unknown': '（未知工作区）',
  'ws.actions': '工作区操作',
  'ws.newIn': '在 {name} 新建会话',
  'ws.remove': '移除工作区',
  'ws.removeConfirm': '移除工作区「{name}」？\n其下 {count} 个会话将被一并删除（目录本身不受影响）。',
  'ws.current': '当前工作区',
  'ws.worktrees': '托管 Worktree…',
  'auto.title': '定时自动化',
  'auto.desc': '按 every（周期）、at（定时）或 cron 触发 prompt（发送到当前会话）或 shell 命令；Web/共享 Server 每 2 秒检查到期任务，支持暂停/恢复/立即执行/删除。',
  'auto.empty': '暂无自动化',
  'auto.newName': '名称（如 每日检查）',
  'auto.triggerType': '触发器',
  'auto.triggerValue': '5m / 2026-12-28T09:00 / 0 9 * * *',
  'auto.actionType': '动作',
  'auto.actionValue': 'Prompt 或 Shell 命令',
  'auto.prompt': 'Prompt 提示词',
  'auto.shell': 'Shell 命令',
  'auto.create': '创建自动化',
  'auto.pause': '暂停',
  'auto.resume': '恢复',
  'auto.run': '立即执行',
  'auto.delete': '删除',
  'auto.deleteConfirm': '删除自动化「{name}」？',
  'auto.created': '已创建自动化 {name}',
  'auto.paused': '已暂停 {name}',
  'auto.resumed': '已恢复 {name}',
  'auto.ran': '已执行 {name}：{outcome}',
  'auto.deleted': '已删除 {name}',
  'auto.failed': '自动化操作失败：{msg}',
  'auto.loadFailed': '加载自动化失败：{msg}',
  'auto.status.active': '运行中',
  'auto.status.paused': '已暂停',
  'auto.status.done': '已结束',
  'auto.next': '下次 {time}',
  'auto.last': '上次 {time} · {outcome}',
  'auto.never': '从未运行',
  'auto.runs': '{n} 次',
  'wt.title': '托管 Worktree',
  'wt.desc': '在独立 git worktree（.omni/worktrees/<名称>，分支 omni/<名称>）中隔离修改；新建后可切换工作区，有未提交改动时删除需确认强制删除。',
  'wt.namePlaceholder': 'worktree 名称（如 feat-login）',
  'wt.create': '新建并切换',
  'wt.empty': '暂无托管 worktree',
  'wt.current': '当前',
  'wt.dirty': '有未提交改动',
  'wt.switch': '切换',
  'wt.delete': '删除',
  'wt.deleteConfirm': '删除 worktree「{name}」？',
  'wt.deleteDirtyConfirm': 'worktree「{name}」有未提交改动，强制删除会丢失这些改动。继续？',
  'wt.created': '已创建 worktree {name}',
  'wt.switched': '已切换到 worktree {name}',
  'wt.removed': '已删除 worktree {name}',
  'wt.failed': 'worktree 操作失败：{msg}',
  'wt.loadFailed': '加载 worktree 失败：{msg}',
  'wt.nameRequired': '请输入 worktree 名称',
  'wt.refresh': '刷新',
  'wt.notRepo': '当前目录不在 git 仓库内',
  'wt.root': '主仓库：{root}',
  'session.actions': '会话操作',
  'session.rename': '重命名',
  'session.titlePrompt': '会话标题',
  'session.fork': '分叉新会话（/fork）',
  'session.export': '导出会话（/export）',
  'session.rewind': '会话检查点（/rewind）',
  'session.pin': '置顶',
  'session.unpin': '取消置顶',
  'session.archive': '归档',
  'session.unarchive': '取消归档',
  'session.archived': '已归档',
  'session.delete': '删除会话',
  'session.deleteConfirm': '删除该会话？此操作不可恢复。',
  'session.deleteNamedConfirm': '删除会话「{name}」？此操作不可恢复。',
  'session.unknown': '未知会话',
  'session.msgCount': '{n} 条消息',
  'approval.confirmTitle': '该操作需要你的确认',
  // /fork 对话框
  'fork.prompt': '分叉新会话：保留前 N 条消息（1..{max}，原会话保留）',
  'fork.invalid': 'N 须为 1..{max} 的整数',
  // /rewind 检查点面板
  'rewind.loading': '加载检查点…',
  'rewind.empty': '暂无检查点——对话轮次会自动打点（每轮用户消息提交时快照工作区修改文件）',
  'rewind.loadFailed': '加载失败：{msg}',
  'rewind.noText': '（无文本）',
  'rewind.diff': '与当前差 Δ{n} 行（+{add} −{rem}）',
  'rewind.same': '与当前一致',
  'rewind.files': '{n} 个文件',
  'rewind.modeCode': '仅代码',
  'rewind.modeChat': '仅对话',
  'rewind.modeBoth': '代码+对话',
  'rewind.oldNote': '（旧检查点，仅代码）',
  'rewind.rollback': '回滚到此处',
  'rewind.confirm': '回滚到检查点 #{index}（{mode}）？对话截断不可恢复。',
  'rewind.done': '已回滚到检查点 #{index}（{mode}，{n} 个文件处理）',
  'rewind.failed': '回滚失败：{msg}',
  // delegate / 工具卡（动态状态）
  'subagent.label': '子代理',
  'subagent.work': '工具',
  'subagent.stop': '⏹ 停止',
  'subagent.stopping': '停止中…',
  'subagent.stoppedBtn': '⏹ 已停止',
  'subagent.earlierDropped': '… 更早 {n} 条已省略',
  'subagent.depth': '运行中（深度 {n}）',
  'subagent.doneSteps': '完成 · {n} 步',
  'tool.runningEllipsis': '运行中…',
  'tool.liveHidden': '… {n} 行被隐藏',
  // composer / 状态
  'composer.planMode': '计划模式',
  'composer.standardMode': '标准模式',
  'composer.ctxTitle': '上下文: {used} / {limit} ({pct}%)',
  'composer.ctxTitleShort': '上下文: {used}',
  // 输入区下方元信息行：首 token / 瞬时速率（同 TUI statusline.speed 段）
  'composer.ft': '首 token {dur}',
  'composer.instant': '请求 {n} tok/s',
  'composer.ftTitle': '本次会话首 token 平均延迟（TTFT）',
  'composer.instantTitle': '当前请求吞吐估算（含首 token 等待）；~ 非精确 tokenizer 计数，停流后隐藏',
  'composer.avgTitle': 'OpenCode 口径：输出含思考 token / 请求开始至流结束耗时；包含首 token 等待，排除工具执行',
  'turn.firstToken': ' · 首 token {dur}',
  'turn.priceDetail': '单价 input ${input} · output ${output} · cache ${cache} /1M（{source}）',
  'turn.priceSrcConfig': '自定义配置',
  'turn.priceSrcEnv': '环境变量',
  'turn.priceSrcSnapshot': 'OpenRouter 快照',
  'turn.priceSrcDefault': '内置默认',
  'model.head': '模型',
  'model.none': '当前无可用模型',
  'model.effortHead': '思考级别',
  'model.contextHead': '上下文窗口',
  'model.noEffort': '该模型未提供思考级别',
  'queue.toSteer': '转为 steer 打断消息',
  'queue.toQueue': '转为排队消息',
  'queue.remove': '删除',
  'queue.takeBack': '取回到输入框',
  'queue.taken': '已取回到输入框',
  'queue.takenToStash': '输入框已有草稿，已存入 Stash',
  'stash.open': '提示词暂存（Stash）',
  'stash.title': '提示词暂存',
  'stash.desc': '暂存的提示词保存在本机并跨会话共享；取回排队消息时若输入框已有草稿，会自动暂存到这里而不覆盖草稿。',
  'stash.saveCurrent': '暂存当前输入',
  'stash.empty': '没有可暂存的内容',
  'stash.saved': '已暂存',
  'stash.restored': '已恢复到输入框',
  'stash.confirmDelete': '删除这条暂存？',
  'stash.untitled': '（无标题）',
  'stash.restore': '恢复',
  'stash.delete': '删除',
  // 目录选择器
  'dir.loading': '加载中…',
  'dir.empty': '此目录下没有子目录',
  'dir.unreadable': '无法读取目录：{msg}',
  // 错误通知（catch 模板）
  'err.workspaceSwitch': '切换工作目录失败：{msg}',
  'err.openSession': '打开会话失败：{msg}',
  'err.fork': 'fork 失败：{msg}',
  'err.delete': '删除失败：{msg}',
  'err.remove': '移除失败：{msg}',
  'err.rename': '重命名失败：{msg}',
  'err.switchModel': '切换失败：{msg}',
  'err.settings': '设置失败：{msg}',
  'err.lang': '语言设置失败：{msg}',
  'err.readImage': '⚠ 无法读取图片：{name}',
  // 子代理任务中心（/tasks Agent View）
  'tasks.title': '子代理任务中心',
  'tasks.loading': '加载中…',
  'tasks.empty': '本次会话还没有子代理（delegate / /orchestrate 之后这里可钻取/追问）',
  'tasks.loadFailed': '加载失败：{msg}',
  'tasks.runningMeta': '运行中 · {step}/{max} 步 · {sec}s',
  'tasks.doneMeta': '{step} 步 · {sec}s',
  'tasks.dropped': '… 更早 {n} 条明细已省略',
  'tasks.result': '结果：',
  'tasks.stop': '⏹ 停止',
  'tasks.stopped': '已请求停止子代理',
  'tasks.resume': '追问续跑',
  'tasks.resuming': '续跑中…',
  'tasks.resumePlaceholder': '输入追问内容（带原上下文继续这个子代理）…',
  'tasks.resumeEmpty': '追问内容不能为空',
  'tasks.resumed': '子代理已按追问继续并给出结果',
  'tasks.resumeFailed': '续跑失败：{msg}',
  'tasks.notResumable': '该子代理不支持续跑（记录缺少运行上下文）',
};
const I18N_EN = {
  'sidebar.new': 'New chat',
  'sidebar.section': 'Workspaces',
  'sidebar.search': 'Search sessions',
  'sidebar.addWorkspace': 'Add workspace',
  'sidebar.settings': 'Settings',
  'sidebar.collapse': 'Collapse sidebar',
  'sidebar.openNav': 'Open navigation',
  'header.sessionActions': 'Session actions (fork/export/checkpoints…)',
  'header.details': 'Open details',
  'header.closeDetails': 'Close details',
  'header.chatTab': 'Chat',
  'hero.tagline': 'omni',
  'hero.preview': 'Preview',
  'hero.workspace': 'Current workspace',
  'composer.attach': 'Select files/images',
  'composer.permission': 'Permissions',
  'composer.plan': 'Plan',
  'composer.settings': 'Run settings',
  'composer.model': 'Switch model & reasoning',
  'composer.send': 'Send message',
  'composer.stop': 'Stop current task',
  'composer.input': 'Type a message',
  'composer.project': 'Switch project',
  'composer.location': 'Working location',
  'composer.branch': 'Switch branch',
  'composer.newChat': 'Type a message to start a new chat',
  'composer.running': 'Running · Enter to queue · ⌘/Ctrl+Enter to steer',
  'composer.runningQueued': 'Running · ⏳ {n} queued · Enter to queue · ⌘/Ctrl+Enter to steer',
  'composer.queued': '⏳ Queued ({n})',
  'composer.chooseSession': 'Select or create a session',
  'composer.deepThink': 'DeepThink',
  'composer.deepThinkTip': 'Think before responding to solve reasoning problems',
  'composer.webSearch': 'Search',
  'composer.webSearchTip': 'Search the web when necessary',
  // message actions
  'msg.copy': 'Copy',
  'msg.continue': 'Continue',
  'msg.rewrite': 'Rewrite',
  'msg.retry': 'Retry',
  'msg.edit': 'Edit message',
  'msg.regenerate': 'Regenerate',
  'msg.versions': 'Message versions',
  'msg.prevVersion': 'Previous version',
  'msg.nextVersion': 'Next version',
  'msg.cancel': 'Cancel',
  'msg.send': 'Send',
  // notifications (top-right alert)
  'notify.copied': 'Copied',
  'notify.copyFailed': 'Copy failed',
  'notify.modelSwitched': 'Switched to {model}',
  'notify.saved': '✓ Saved',
  'notif.title': 'Notifications',
  'notif.desc': 'Categorized notifications for completed turns, approvals, questions, errors and background subagents; unread markers appear on the bell and session rows, and clicking opens the session and marks it read.',
  'notif.empty': 'No notifications',
  'notif.noneMatch': 'No notifications in this category',
  'notif.markAll': 'Mark all read',
  'notif.clearRead': 'Clear read',
  'notif.allRead': 'Marked {n} notifications as read',
  'notif.cleared': 'Cleared read notifications',
  'notif.unread': '{n} unread',
  'notif.cat.all': 'All',
  'notif.cat.permission': 'Permission',
  'notif.cat.question': 'Question',
  'notif.cat.done': 'Done',
  'notif.cat.error': 'Error',
  'notif.cat.subagent': 'Subagent',
  'notif.cat.info': 'Info',
  'notif.permissionText': 'Approval needed: {tool} · {summary}',
  'notif.questionText': 'Waiting for answer: {question}',
  'notif.doneText': 'Turn completed',
  'notif.errorText': 'Request failed: {msg}',
  'notif.subagentDone': 'Background subagent "{name}" completed',
  'notif.subagentFailed': 'Background subagent "{name}" failed',
  'notif.mcpGap': 'MCP event stream gap: {server}/{event} (events may be missing)',
  'notif.sessionLabel': 'Session: {name}',
  // attachments
  'attach.remove': 'Remove attachment',
  'attach.imageTooLarge': '⚠ Image exceeds 4MB limit, skipped: {name}',
  'attach.modelNoImage': 'Image kept. Switch to a model that supports images before sending: {name}',
  'attach.truncated': '(truncated; use read_file for the full file)',
  'attach.running': '⚠ Cannot attach files while running — wait for the current reply to finish',
  'attach.image': 'Image',
  'attach.path': 'Path',
  'perm.full': 'Full access',
  'perm.safe': 'Auto-approve',
  'perm.ask': 'Ask to approve',
  'perm.read': 'Read only',
  'perm.readDesc': 'Only read files and browse directories; no writing or command execution',
  'perm.head': 'How should we approve actions?',
  'perm.more': 'Learn more',
  'perm.askDesc': 'Always ask when editing external files and using the internet',
  'perm.safeDesc': 'Ask only for detected risky actions',
  'perm.fullDesc': 'Unrestricted access to the internet and any file on your computer',
  'perm.fullTitle': 'Full access',
  'approval.head': '⚠ Approval required',
  'approval.allow': 'Allow',
  'approval.deny': 'Deny',
  'approval.allowed': '✓ Allowed',
  'approval.denied': '✗ Denied',
  'approval.fromSession': '· from session "{name}"',
  'ask.head': '? Ask the user',
  'ask.cancel': 'Cancel',
  'ask.confirm': 'Confirm',
  'ask.customPlaceholder': 'Custom input (optional)',
  'ask.userChoice': '(User chose: {choices})',
  'ask.userCancelled': '(User cancelled)',
  'approval.remember': 'Remember for session',
  'approval.denyFeedback': 'Deny with note…',
  'approval.feedbackPlaceholder': 'Tell Omni what to do instead (empty = deny)',
  'approval.feedbackSend': 'Submit deny note',
  'approval.allowedSession': '✓ Allowed (remembered for session)',
  'approval.deniedFeedback': '✗ Denied with note: {feedback}',
  'ask.progress': 'Question {n}/{total}',
  'ask.next': 'Next',
  'ask.back': 'Back',
  'ask.unanswered': 'Unanswered',
  'ask.userChoiceMulti': '(User answers: {answers})',
  'thinking.running': 'thinking · {dur}',
  'thinking.done': 'thinking · {n} chars · {dur}',
  'thinking.collapsed': 'thinking · {dur}',
  'thinking.deep.running': 'Thinking',
  'thinking.deep.done': 'Thought for {n} seconds',
  'thinking.deep.doneOne': 'Thought for 1 second',
  'thinking.deep.stopped': 'Stopped',
  'tool.running': 'Running',
  'tool.failed': 'Failed',
  'tool.ok': 'Done',
  'tool.noOutput': '(no output)',
  'tool.nchars': '{n} chars',
  'search.result': 'Search results',
  'search.panelLabel': 'Search results',
  'search.readPage': 'Read 1 web page',
  'search.readPages': 'Read {n} web pages',
  'search.fetchedPage': 'Read page',
  'search.noSources': 'No sources',
  'search.noResults': 'No results found',
  'search.failed': 'Search failed',
  'search.failedFetch': 'Page fetch failed',
  'search.deepOne': 'Found 1 web page',
  'search.deepPages': 'Found {n} web pages',
  'search.deepNoResults': 'No suitable results found',
  'search.deepFailed': 'Search currently unavailable',
  'timeline.thinking': 'Thinking',
  'timeline.done': 'Thought for {n} seconds',
  'timeline.doneOne': 'Thought for 1 second',
  'timeline.stopped': 'Stopped',
  'timeline.searching': 'Searching',
  'timeline.browsing': 'Browsing pages',
  'timeline.searchingQuery': 'Searching “{q}”',
  'timeline.deepSearching': 'Searching the web',
  'timeline.openingUrl': 'Opening page {url}',
  'timeline.openFailed': 'Browse failed',
  'timeline.onePage': 'Browsed 1 page',
  'timeline.pages': 'Browsed {n} pages',
  'timeline.viewAllPages': 'View all {n} pages',
  'timeline.findIntro': 'Find keywords',
  'timeline.finding': 'Finding keywords',
  'timeline.findFailed': 'Find failed',
  'timeline.readLinkFailed': 'Read link failed',
  'timeline.thinkingSwitch': 'Thought process',
  'timeline.readingLink': 'Reading links',
  'timeline.imageSearching': 'Searching by image...',
  'export.title': 'Export session',
  'export.format': 'Format',
  'export.location': 'Location',
  'export.markdown': 'Markdown',
  'export.json': 'JSON',
  'export.project': 'Project',
  'export.temp': 'Temp',
  'export.options': 'Options',
  'export.thinking': 'Thinking',
  'export.tools': 'Tools',
  'export.sanitize': 'Sanitize',
  'export.include': 'include',
  'export.exclude': 'exclude',
  'export.on': 'on',
  'export.off': 'off',
  'export.copy': 'Copy',
  'export.save': 'Save to file',
  'export.copied': 'Copied to clipboard',
  'export.saved': 'Saved to',
  'export.resultTitle': 'Session exported',
  'export.copyPath': 'Copy path',
  'export.pathCopied': 'copied',
  'export.failed': 'Failed to export session: {msg}',
  'export.hint': '↑↓ select · ←→/space toggle · Enter save · C copy',
  'export.close': 'Close',
  'fork.title': 'Fork session',
  'fork.full': 'Full session',
  'fork.pending': 'Forking session…',
  'fork.done': 'Forked session',
  'fork.empty': 'This session has no user messages yet',
  'fork.fromMessage': 'Fork from this message',
  'fork.attachments': '({n} attachments)',
  'msg.fork': 'Fork from this message',
  // 子代理
  'subagent.running': 'Running',
  'subagent.thinking': 'Thinking',
  'subagent.stopped': 'Stopped',
  'cmd.title': 'Command output',
  'cmd.executed': 'Command executed.',
  'cmd.loading': 'Running…',
  'cmd.failed': '✗ Command failed: {msg}',
  'cmd.none': 'Command executed (no output)',
  'send.failed': '✗ Send failed: {msg}',
  'session.new': 'New chat',
  'session.newStarted': 'New session started (old one kept in the list)',
  'session.title': 'Session',
  'session.timeToday': 'Today',
  'session.timeYesterday': 'Yesterday',
  'session.time7days': '7 Days',
  'session.time30days': '30 Days',
  'empty.sessions': 'No sessions',
  'empty.searchSessions': 'No matching sessions',
  'pet.settings': 'Pet',
  'pet.settingsTitle': 'Pet settings',
  'pet.paneTitle': 'Pet',
  'pet.paneSub': 'A companion that follows your tasks. Hidden by default; turn it on to display it in chat.',
  'pet.showWeb': 'Show pet in chat',
  'pet.showWebDesc': 'Display the companion widget in the top-right corner of the Web chat page.',
  'pet.skin': 'Appearance',
  'pet.skinDesc': 'Choose a built-in dog/cat skin or switch to an imported custom sprite.',
  'pet.deleteSkin': 'Delete skin',
  'pet.confirmDelete': 'Delete custom pet skin "{name}"? This cannot be undone.',
  'pet.importTitle': 'Import custom sprite',
  'pet.importDesc': 'Import transparent PNG/WebP (1536×1872 or 1536×2288, max 20 MiB). v2 sprites gaze toward the cursor when idle.',
  'pet.importBtn': 'Import sprite…',
  'pet.errSize': 'Image must not exceed 20 MiB',
  'pet.errDimensions': 'Image dimensions must be 1536×1872 or 1536×2288',
  'pet.desktopTitle': 'Floating desktop pet',
  'pet.desktopDesc': 'Show the standalone Omni pet window on your desktop (draggable across screens).',
  'history.more': 'Show {n} earlier ({t} turns)',
  'settings.general': 'General',
  'settings.theme': 'Theme',
  'settings.model': 'Model',
  'settings.workspace': 'Workspace',
  'settings.apikey': 'Model config',
  'settings.about': 'About',
  'settings.account': 'Account',
  'settings.logout': 'Sign out',
  'settings.generalSub': 'Base behavior for session runs.',
  'settings.themeSub': 'Color scheme. Applies immediately and is saved.',
  'settings.modelSub': 'Switch the model and reasoning depth.',
  'settings.workspaceSub': 'Root directory the agent reads/writes files and runs commands in.',
  'settings.apikeySub': 'Configure endpoints, keys, reasoning levels and context length. Supports providers groups (one endpoint with multiple models) — same fields as providers in omni.json, saved to the global config file.',
  'settings.mcp': 'MCP servers',
  'settings.mcpSub': 'External tool servers (local commands / remote HTTP). Changes are saved to the global config and take effect immediately; reconnect servers that failed.',
  'settings.skills': 'Skills',
  'settings.skillsSub': 'Skills the model loads on demand (SKILL.md). New skills go to the project .agents/skills and are discovered after refresh; use /skill find|add for registry installs.',
  'settings.plugins': 'Plugins',
  'settings.pluginsSub': 'A plugin is a plugin.json bundle (skills/agents/hooks/mcpServers). Installing enables it; hooks/MCP run commands, so only install trusted sources.',
  'settings.history': 'Data',
  'settings.historySub': 'Export all sessions as a ZIP (DeepSeek chat-demo history format), or import a ZIP to replace all current history.',
  'backup.exportTitle': 'Export history',
  'backup.exportDesc': 'Download omni_data-DATE.zip (manifest + session JSON + index); API keys and settings are not included.',
  'backup.export': 'Export ZIP',
  'backup.exported': 'History exported',
  'backup.exportFailed': 'Export failed: {msg}',
  'backup.importTitle': 'Import history',
  'backup.importDesc': 'Choose a DeepSeek / Omni history ZIP; validated archives replace all current sessions, failures keep existing history.',
  'backup.import': 'Import ZIP',
  'backup.confirmImport': 'Import will replace all current session history and cannot be undone. Continue?',
  'backup.imported': 'Imported {n} sessions',
  'backup.importFailed': 'Import failed: {msg}',
  'settings.autoReview': 'AI auto-approval',
  'settings.autoReviewDesc': 'Requests that need approval are first reviewed by the model (approve/deny); review failures fall back to manual approval. Permission and sandbox boundaries are unchanged.',
  'settings.autoReviewShort': 'Auto review',
  'settings.showCost': 'Cost display',
  'settings.showCostDesc': 'Show token cost estimates in the status row and turn stats; hiding only affects display, usage is still tracked.',
  'settings.showCostShort': 'Show cost',
  'settings.systemNotify': 'Desktop notifications',
  'settings.systemNotifyDesc': 'Use system notifications for completed turns, approvals, questions and errors while the page is in the background (asks permission on first enable; foreground pages keep in-app notifications only).',
  'notif.systemDenied': 'Notification permission was denied; allow notifications in your browser site settings',
  'notif.systemUnsupported': 'System notifications are not supported in this environment',
  'notif.systemEnabled': 'Desktop notifications enabled',
  'notif.systemDisabled': 'Desktop notifications disabled',
  'plugin.refresh': 'Refresh',
  'plugin.empty': 'No plugins installed (install from a local path or git URL below)',
  'plugin.installTitle': 'Install plugin',
  'plugin.installDesc': 'Local path or git URL; installs to ~/.config/omni/plugins and adds it to the global plugins list.',
  'plugin.install': 'Install',
  'plugin.enabled': 'Enabled',
  'plugin.disabled': 'Disabled',
  'plugin.enable': 'Enable',
  'plugin.disable': 'Disable',
  'plugin.remove': 'Remove',
  'plugin.count': '{n} plugins',
  'plugin.installConfirm': 'Install and enable "{src}"? Hooks/MCP run commands — make sure the source is trusted.',
  'plugin.removeConfirm': 'Remove plugin "{name}"? (folder + enabled list)',
  'plugin.installed': 'Plugin "{name}" installed and enabled',
  'plugin.removed': 'Plugin "{name}" removed',
  'plugin.hooks': 'hooks: {list}',
  'plugin.mcp': 'MCP: {list}',
  'mcp.reconnect': 'Reconnect',
  'mcp.empty': 'No MCP servers yet — add one below or via /mcp add',
  'mcp.addTitle': 'Add server',
  'mcp.addHint': 'Same syntax as /mcp add: command [args], or --url <http> [--approval <mode>].',
  'mcp.namePh': 'Server name',
  'mcp.cmdPh': 'command [args] or --url <http>',
  'mcp.add': 'Add',
  'mcp.approval': 'Approval mode',
  'mcp.enabledPh': 'Enabled tools (comma-separated, empty = all)',
  'mcp.disabledPh': 'Disabled tools (comma-separated)',
  'mcp.installTitle': 'Install from registry',
  'mcp.installPh': 'registry id',
  'mcp.install': 'Install',
  'mcp.login': 'Login',
  'mcp.delete': 'Delete',
  'mcp.tools': 'Tools',
  'mcp.resources': 'Resources',
  'mcp.prompts': 'Prompts',
  'mcp.unconnected': 'Not connected',
  'mcp.stdio': 'Local command',
  'mcp.http': 'Remote HTTP',
  'mcp.confirmDelete': 'Delete MCP server "{name}"?',
  'mcp.count': '{n} servers',
  'mcp.reconnected': 'Reconnected ({n} tools now)',
  'skill.refresh': 'Refresh',
  'skill.empty': 'No skills found — create one below or via /skill find',
  'skill.createTitle': 'New skill',
  'skill.namePh': 'Skill name (lowercase, digits, hyphens)',
  'skill.descPh': 'One-line description (used for selection)',
  'skill.create': 'Create',
  'skill.show': 'View',
  'skill.delete': 'Delete',
  'skill.confirmDelete': 'Delete skill "{name}"?',
  'skill.findTitle': 'Install from registry',
  'skill.findPh': 'Keyword (e.g. code-review)',
  'skill.find': 'Search',
  'skill.global': 'Global',
  'skill.manual': 'Manual only',
  'skill.subagent': 'Subagent',
  'skill.count': '{n} skills',
  'settings.permission': 'Permission level',
  'settings.permissionDesc': 'Confirmation policy before running commands: safe asks on risky ops, ask asks always, read is read-only.',
  'settings.permSafe': 'safe · ask on risky',
  'settings.permFull': 'full · allow all',
  'settings.permAsk': 'ask · ask always',
  'settings.permRead': 'read · read-only',
  'settings.plan': 'Plan mode',
  'settings.planDesc': 'Research and output a plan only, without modifying files.',
  'settings.lang': 'Language',
  'settings.langDesc': 'UI language. Applies immediately.',
  'settings.concurrency': 'Max concurrent sessions',
  'settings.concurrencyDesc': 'Number of sessions allowed to run simultaneously (1-16). New messages queue when at limit.',
  // providers
  'provider.ungrouped': 'Ungrouped',
  'provider.new': '+ New provider',
  'provider.empty': 'No providers yet — click "+ New provider" to add one',
  'provider.baseURL': 'Endpoint (baseURL)',
  'provider.baseURLDesc': 'OpenAI-compatible API address, e.g. <code>https://api.deepseek.com/v1</code>.',
  'provider.apiKey': 'API Key',
  'provider.apiKeyDesc': 'The key is masked; click the eye to reveal it.',
  'provider.eye': 'Show/Hide API key',
  'provider.fetch': 'Fetch models',
  'provider.save': 'Save',
  'provider.delete': 'Delete',
  'provider.userAgent': 'User-Agent',
  'provider.userAgentDesc': 'Some gateways require a custom User-Agent to bypass WAF.',
  'provider.headers': 'Custom headers',
  'provider.headersPh': 'x-opencode-session: {sessionId}',
  'provider.headersDesc': 'One header per line as "Name: value"; values support the {sessionId} placeholder (resolved to the current session id). Gateways such as OpenCode Go require x-opencode-session.',
  'provider.models': 'Model list',
  'provider.modelsCount': '{n} models',
  'provider.enableHint': 'Enable this model',
  'provider.disableHint': 'Disable this model (remove config)',
  'provider.editHint': 'Click a row to edit context, effort, etc.',
  'provider.editTitle': 'Edit model',
  'provider.autoFetchFail': 'Auto-fetch of models failed — click "Refresh models" to retry',
  'provider.addPlaceholder': 'Custom model name',
  'provider.searchProvider': 'Search providers…',
  'provider.searchModel': 'Search models…',
  'provider.noMatch': 'No match',
  'provider.fromModelsDev': 'from models.dev',
  'provider.colName': 'Model',
  'provider.colApiModel': 'apiModel',
  'provider.colDefault': 'Default',
  'provider.colEffort': 'Effort',
  'provider.colContext': 'Context',
  'provider.colOps': 'Actions',
  'provider.addModel': 'Add',
  'provider.setDefault': 'Set default',
  'provider.edit': 'Edit',
  'provider.removeModel': 'Delete model',
  'provider.removeConfirm': 'Delete model "{name}"?',
  'provider.removeProviderConfirm': 'Delete provider "{name}" and all its models?',
  'provider.namePlaceholder': 'Provider name (e.g. bigmodel)',
  'provider.inherit': 'Inherit endpoint',
  'provider.override': 'Override endpoint',
  'provider.migrate': 'Migrate to provider',
  'provider.migrateHint': 'Same endpoint as provider "{p}" — can be merged into the group',
  'provider.migrateDone': 'Migrated',
  'provider.fetched': 'Got {n} models; check the ones to enable',
  'provider.addSelected': 'Add selected',
  'provider.fetchFail': 'Fetch failed',
  'provider.fetchEmpty': 'No models returned — check baseURL / API key.',
  'provider.fetching': 'Fetching…',
  'provider.selectHint': 'Check models to enable',
  'provider.saved': '✓ Saved',
  'provider.defaultSet': 'Set as default',
  'provider.needDefault': 'Set another default model first',
  'provider.noBaseURL': 'Fill in baseURL first',
  'provider.refresh': 'Refresh model list',
  'provider.catalogBadge': 'catalog',
  'provider.catalogCount': '+{n} catalog',
  'provider.add': 'Add',
  'provider.addHint': 'Add to group models',
  'provider.emptyModels': 'No models yet — click "Fetch models" above or type a model name to add',
  'provider.emptyModelsFetch': 'No models yet — click "Fetch models" and check the ones to enable',
  'provider.newName': 'New provider name',
  // model list form fields + error messages (localization)
  'provider.fldBaseURL': 'baseURL',
  'provider.fldApiKey': 'API Key',
  'provider.fldEfforts': 'Reasoning efforts',
  'provider.fldEffort': 'Current effort',
  'provider.fldContext': 'Context length',
  'provider.fldApiModel': 'apiModel',
  'provider.fldDisplay': 'Display name',
  'provider.defaultBadge': 'Default',
  'provider.errSave': 'Save failed: {msg}',
  'provider.errDelete': 'Delete failed: {msg}',
  'provider.errAdd': 'Add failed: {msg}',
  'provider.errMigrate': 'Migrate failed: {msg}',
  'provider.errSetDefault': 'Set default failed: {msg}',
  'provider.errFetch': 'Fetch failed: {msg}',
  'settings.themeName': 'UI theme',
  'settings.themeDesc': 'Light / Dark / System (system follows the OS color scheme).',
  'settings.themeNamed': 'Named themes',
  'settings.themeNamedDesc': 'Shares the theme catalog with the TUI (built-ins + custom themes/*.json); search/arrow highlight previews live, Enter or click saves, Esc restores.',
  'settings.themeSearch': 'Search themes…',
  'theme.custom': 'custom',
  'theme.project': 'project',
  'settings.statusbar': 'Status bar',
  'settings.statusbarSub': 'Choose which stats appear below the input area (same as the CLI/TUI footer stats).',
  'statusbar.speed': 'First token / Rate',
  'statusbar.cache': 'Cache hit',
  'statusbar.tokens': 'In / Out tokens',
  'statusbar.context': 'Context',
  'settings.themeLight': 'Light',
  'settings.themeDark': 'Dark',
  'settings.themeSystem': 'System',
  'settings.modelName': 'Model',
  'settings.modelDesc': 'Switch the model and reasoning depth.',
  'settings.cwd': 'Current directory',
  'settings.browse': 'Browse…',
  'settings.cfgModel': 'Model to configure',
  'settings.cfgModelDesc': 'Select the model to edit; fields below follow its config.',
  'settings.baseURL': 'Endpoint (baseURL)',
  'settings.baseURLDesc': 'OpenAI-compatible API base URL, e.g. https://api.deepseek.com/v1.',
  'settings.apiKey': 'API Key',
  'settings.apiKeyDesc': 'Leave empty to keep the key already saved in the config file.',
  'settings.save': 'Save',
  'settings.saved': '✓ Saved to config file',
  'settings.variants': 'Reasoning levels (variants)',
  'settings.variantsDesc': 'Comma-separated, e.g. low,medium,high,xhigh,max; the model only supports these. Leave empty to inherit global.',
  'settings.effortCurrent': 'Current level',
  'settings.effortCurrentDesc': 'Which level to use by default.',
  'settings.context': 'Context length',
  'settings.contextDesc': 'Model context window size (tokens), e.g. 128000.',
  'settings.version': 'Version',
  'settings.server': 'Server',
  'settings.tools': 'Available tools',
  'settings.toolsCount': '{n} tools',
  'modal.rewindTitle': 'Session checkpoints (/rewind)',
  'modal.rewindSub': 'Snapshotted every turn; three restore modes: code-only / conversation-only / both. The list also shows diffs against the current workspace.',
  'settings.language': 'Interface language',
  'settings.languageDesc': 'Switch in Settings → General → Language (中文 / English); takes effect immediately after saving.',
  'modal.dirTitle': 'Choose workspace',
  'modal.up': 'Up',
  'modal.cancel': 'Cancel',
  'modal.select': 'Select this folder',
  'modal.close': 'Close',
  // Shortcuts
  'settings.shortcuts': 'Shortcuts',
  'settings.shortcutsSub': 'View and customize keyboard shortcuts: click Record and press a combination to bind, Backspace to clear, Esc to cancel; conflicts are detected automatically.',
  'shortcut.groupSessions': 'Sessions',
  'shortcut.groupView': 'View',
  'shortcut.groupClipboard': 'Clipboard',
  'shortcut.groupModel': 'Model',
  'shortcut.groupPermission': 'Permission',
  'shortcut.groupSystem': 'System',
  'shortcut.groupCommands': 'Commands',
  'shortcut.record': 'Record',
  'shortcut.recording': 'Press keys…',
  'shortcut.enabled': 'Enabled',
  'shortcut.disabled': 'Disabled',
  'shortcut.unbound': 'Unbound',
  'shortcut.conflict': 'Conflict: {combo} is already bound to "{label}"',
  'shortcut.restore': 'Restore defaults',
  'shortcut.restoreConfirm': 'Restore all default shortcuts?',
  'shortcut.cheatsheetTitle': 'Keyboard shortcuts',
  'shortcut.cheatsheetHint': 'Rebind in Settings → Shortcuts',
  'shortcut.switchTitle': 'Search everything',
  'shortcut.switchSub': 'Sessions · Commands · Files · Settings',
  'shortcut.switchPlaceholder': 'Search sessions, commands, files, settings… Enter creates when nothing matches',
  'shortcut.switchEmpty': 'No matches · Enter starts a new session and sends',
  'shortcut.switchHintNav': 'Navigate',
  'shortcut.switchHintEnter': 'Run / create if empty',
  'shortcut.switchHintArgs': 'Args are prefilled',
  'shortcut.switchHintEsc': 'Close',
  'shortcut.newSession': 'New session',
  'shortcut.newSessionDesc': 'Create a new session (works while running)',
  'shortcut.sessionSwitch': 'Search everything',
  'shortcut.sessionSwitchDesc': 'Open the unified search palette for sessions, slash commands, files, and settings; Enter creates a session when nothing matches',
  'palette.groupSessions': 'Sessions',
  'palette.groupCommands': 'Commands',
  'palette.groupRecommended': 'Suggested commands',
  'palette.groupFiles': 'Files',
  'palette.groupSettings': 'Settings',
  'palette.loadingFiles': 'Searching files…',
  'palette.fileSearchFailed': 'File search failed',
  'palette.noResults': 'No matches',
  'palette.noResultsCreate': 'No matches · Enter to start a new session with "{q}"',
  'palette.noData': 'Nothing to search yet',
  'palette.current': 'Current',
  'palette.kindSession': 'Session',
  'palette.kindCommand': 'Command',
  'palette.kindFile': 'File',
  'palette.kindDir': 'Folder',
  'palette.kindSetting': 'Setting',
  'palette.needsArg': 'Prefill args',
  'palette.resultsLabel': 'Search results',
  'palette.noReply': 'No reply to copy',
  'palette.noCwd': 'Working directory is unavailable',
  'palette.noRunning': 'No task is currently running',
  'palette.stopped': 'Stopped the current task',
  'palette.aboutDesc': 'Version, server, account and available tools',
  'shortcut.sessionActions': 'Session actions',
  'shortcut.sessionActionsDesc': 'Fork / export / checkpoints / rename / delete',
  'shortcut.stopTask': 'Stop current task',
  'shortcut.stopTaskDesc': 'Interrupt the running agent turn',
  'shortcut.toggleSidebar': 'Toggle sidebar',
  'shortcut.toggleSidebarDesc': 'Expand / collapse the session sidebar (desktop)',
  'shortcut.focusSearch': 'Focus session search',
  'shortcut.focusSearchDesc': 'Focus the sidebar session search (when not typing)',
  'shortcut.cycleTheme': 'Cycle theme',
  'shortcut.cycleThemeDesc': 'Light → dark → system',
  'shortcut.fullscreen': 'Toggle fullscreen',
  'shortcut.fullscreenDesc': 'Enter / exit browser fullscreen',
  'shortcut.scrollTop': 'Scroll to top',
  'shortcut.scrollTopDesc': 'Scroll message area to top',
  'shortcut.scrollBottom': 'Scroll to bottom',
  'shortcut.scrollBottomDesc': 'Scroll message area to bottom',
  'shortcut.copyLastReply': 'Copy last reply',
  'shortcut.copyLastReplyDesc': 'Copy the last assistant reply',
  'shortcut.copyTitle': 'Copy session title',
  'shortcut.copyTitleDesc': 'Copy the current session title',
  'shortcut.copyId': 'Copy session ID',
  'shortcut.copyIdDesc': 'Copy the current session ID',
  'shortcut.openModelPanel': 'Open model panel',
  'shortcut.openModelPanelDesc': 'Open the model & reasoning-level panel',
  'shortcut.cyclePermission': 'Cycle permission',
  'shortcut.cyclePermissionDesc': 'read → ask → safe → full (silent)',
  'shortcut.openSettings': 'Open settings',
  'shortcut.openSettingsDesc': 'Open the settings dialog',
  'shortcut.cheatsheet': 'Shortcut cheatsheet',
  'shortcut.cheatsheetDesc': 'View all shortcuts and current bindings',
  'shortcut.planMode': 'Toggle plan mode',
  'shortcut.planModeDesc': 'Read-only research mode',
  'shortcut.searchPlaceholder': 'Search feature or shortcut… (click an item to rebind in settings)',
  'shortcut.jumpToSettings': 'Click to rebind in Settings → Shortcuts',
  'shortcut.noMatch': 'No shortcut matches "{q}" — try a feature name, group, or key like ⌘K',
  // workspace / session (sidebar chrome + action menus)
  'ws.unknown': '(unknown workspace)',
  'ws.actions': 'Workspace actions',
  'ws.newIn': 'New session in {name}',
  'ws.remove': 'Remove workspace',
  'ws.removeConfirm': 'Remove workspace "{name}"?\nIts {count} sessions will be deleted too (the folder itself is untouched).',
  'ws.current': 'Current workspace',
  'ws.worktrees': 'Managed worktrees…',
  'auto.title': 'Automations',
  'auto.desc': 'Run a prompt (sent to the current session) or a shell command on every/at/cron triggers; the Web/shared server checks due tasks every 2s and supports pause/resume/run now/delete.',
  'auto.empty': 'No automations yet',
  'auto.newName': 'Name (e.g. Daily checks)',
  'auto.triggerType': 'Trigger',
  'auto.triggerValue': '5m / 2026-12-28T09:00 / 0 9 * * *',
  'auto.actionType': 'Action',
  'auto.actionValue': 'Prompt or shell command',
  'auto.prompt': 'Prompt',
  'auto.shell': 'Shell command',
  'auto.create': 'Create automation',
  'auto.pause': 'Pause',
  'auto.resume': 'Resume',
  'auto.run': 'Run now',
  'auto.delete': 'Delete',
  'auto.deleteConfirm': 'Delete automation "{name}"?',
  'auto.created': 'Created automation {name}',
  'auto.paused': 'Paused {name}',
  'auto.resumed': 'Resumed {name}',
  'auto.ran': 'Ran {name}: {outcome}',
  'auto.deleted': 'Deleted {name}',
  'auto.failed': 'Automation action failed: {msg}',
  'auto.loadFailed': 'Failed to load automations: {msg}',
  'auto.status.active': 'Active',
  'auto.status.paused': 'Paused',
  'auto.status.done': 'Done',
  'auto.next': 'Next {time}',
  'auto.last': 'Last {time} · {outcome}',
  'auto.never': 'never run',
  'auto.runs': '{n} runs',
  'wt.title': 'Managed worktrees',
  'wt.desc': 'Isolate changes in git worktrees (.omni/worktrees/<name>, branch omni/<name>); switch workspace to a worktree, and confirm force-delete when it has uncommitted changes.',
  'wt.namePlaceholder': 'worktree name (e.g. feat-login)',
  'wt.create': 'Create & switch',
  'wt.empty': 'No managed worktrees yet',
  'wt.current': 'Current',
  'wt.dirty': 'Uncommitted changes',
  'wt.switch': 'Switch',
  'wt.delete': 'Delete',
  'wt.deleteConfirm': 'Delete worktree "{name}"?',
  'wt.deleteDirtyConfirm': 'Worktree "{name}" has uncommitted changes; force delete will discard them. Continue?',
  'wt.created': 'Created worktree {name}',
  'wt.switched': 'Switched to worktree {name}',
  'wt.removed': 'Removed worktree {name}',
  'wt.failed': 'Worktree operation failed: {msg}',
  'wt.loadFailed': 'Failed to load worktrees: {msg}',
  'wt.nameRequired': 'Enter a worktree name',
  'wt.refresh': 'Refresh',
  'wt.notRepo': 'Current directory is not a git repository',
  'wt.root': 'Repository: {root}',
  'session.actions': 'Session actions',
  'session.rename': 'Rename',
  'session.titlePrompt': 'Session title',
  'session.fork': 'Fork new session (/fork)',
  'session.export': 'Export session (/export)',
  'session.rewind': 'Session checkpoints (/rewind)',
  'session.pin': 'Pin',
  'session.unpin': 'Unpin',
  'session.archive': 'Archive',
  'session.unarchive': 'Unarchive',
  'session.archived': 'Archived',
  'session.delete': 'Delete session',
  'session.deleteConfirm': 'Delete this session? This cannot be undone.',
  'session.deleteNamedConfirm': 'Delete session "{name}"? This cannot be undone.',
  'session.unknown': 'Unknown session',
  'session.msgCount': '{n} messages',
  'approval.confirmTitle': 'This action needs your confirmation',
  // /fork dialog
  'fork.prompt': 'Fork new session: keep the first N messages (1..{max}; the original session is kept)',
  'fork.invalid': 'N must be an integer from 1 to {max}',
  // /rewind checkpoint panel
  'rewind.loading': 'Loading checkpoints…',
  'rewind.empty': 'No checkpoints yet — sessions are snapshotted automatically each turn (modified workspace files are recorded when you submit a message)',
  'rewind.loadFailed': 'Failed to load: {msg}',
  'rewind.noText': '(no text)',
  'rewind.diff': 'Δ{n} lines different from current (+{add} −{rem})',
  'rewind.same': 'same as current',
  'rewind.files': '{n} files',
  'rewind.modeCode': 'Code only',
  'rewind.modeChat': 'Chat only',
  'rewind.modeBoth': 'Code+chat',
  'rewind.oldNote': '(legacy, code only)',
  'rewind.rollback': 'Roll back to here',
  'rewind.confirm': 'Roll back to checkpoint #{index} ({mode})? Truncated chat cannot be recovered.',
  'rewind.done': 'Rolled back to checkpoint #{index} ({mode}, {n} files processed)',
  'rewind.failed': 'Rollback failed: {msg}',
  // delegate / tool card (dynamic states)
  'subagent.label': 'Subagent',
  'subagent.work': 'tool',
  'subagent.stop': '⏹ Stop',
  'subagent.stopping': 'Stopping…',
  'subagent.stoppedBtn': '⏹ Stopped',
  'subagent.earlierDropped': '… {n} earlier entries omitted',
  'subagent.depth': 'Running (depth {n})',
  'subagent.doneSteps': 'Done · {n} steps',
  'tool.runningEllipsis': 'Running…',
  'tool.liveHidden': '… {n} lines hidden',
  // composer / status
  'composer.planMode': 'Plan mode',
  'composer.standardMode': 'Standard mode',
  'composer.ctxTitle': 'Context: {used} / {limit} ({pct}%)',
  'composer.ctxTitleShort': 'Context: {used}',
  // Composer meta row: first token / instantaneous rate (same as TUI statusline.speed)
  'composer.ft': 'First token {dur}',
  'composer.instant': 'Request {n} tok/s',
  'composer.ftTitle': 'Average first-token latency (TTFT) this session',
  'composer.instantTitle': 'Estimated current request throughput including first-token wait; hides after stalls',
  'composer.avgTitle': 'OpenCode convention: output including reasoning / request-to-stream-end duration; includes first-token wait, excludes tool execution',
  'turn.firstToken': ' · first token {dur}',
  'turn.priceDetail': 'prices input ${input} · output ${output} · cache ${cache} /1M ({source})',
  'turn.priceSrcConfig': 'custom config',
  'turn.priceSrcEnv': 'env vars',
  'turn.priceSrcSnapshot': 'OpenRouter snapshot',
  'turn.priceSrcDefault': 'builtin default',
  'model.head': 'Model',
  'model.none': 'No model available',
  'model.effortHead': 'Reasoning',
  'model.contextHead': 'Context',
  'model.noEffort': 'This model has no reasoning levels',
  'queue.toSteer': 'Convert to steer interrupt message',
  'queue.toQueue': 'Convert to queued message',
  'queue.remove': 'Remove',
  'queue.takeBack': 'Take back to composer',
  'queue.taken': 'Taken back to composer',
  'queue.takenToStash': 'Draft preserved; taken-back message saved to Stash',
  'stash.open': 'Prompt stash',
  'stash.title': 'Prompt stash',
  'stash.desc': 'Stashed prompts are stored locally and shared across sessions; taking back a queued message with a non-empty draft saves it here instead of overwriting the draft.',
  'stash.saveCurrent': 'Stash current input',
  'stash.empty': 'Nothing to stash',
  'stash.saved': 'Stashed',
  'stash.restored': 'Restored to composer',
  'stash.confirmDelete': 'Delete this stash entry?',
  'stash.untitled': '(untitled)',
  'stash.restore': 'Restore',
  'stash.delete': 'Delete',
  // folder picker
  'dir.loading': 'Loading…',
  'dir.empty': 'No subdirectories here',
  'dir.unreadable': 'Cannot read directory: {msg}',
  // error notifications (catch templates)
  'err.workspaceSwitch': 'Failed to switch workspace: {msg}',
  'err.openSession': 'Failed to open session: {msg}',
  'err.fork': 'Fork failed: {msg}',
  'err.delete': 'Delete failed: {msg}',
  'err.remove': 'Remove failed: {msg}',
  'err.rename': 'Rename failed: {msg}',
  'err.switchModel': 'Switch failed: {msg}',
  'err.settings': 'Settings update failed: {msg}',
  'err.lang': 'Failed to set language: {msg}',
  'err.readImage': '⚠ Could not read image: {name}',
  // Subagent task center (/tasks Agent View)
  'tasks.title': 'Subagent task center',
  'tasks.loading': 'Loading…',
  'tasks.empty': 'No subagents in this session yet (delegate / /orchestrate show up here for inspection)',
  'tasks.loadFailed': 'Load failed: {msg}',
  'tasks.runningMeta': 'Running · {step}/{max} steps · {sec}s',
  'tasks.doneMeta': '{step} steps · {sec}s',
  'tasks.dropped': '… {n} earlier entries omitted',
  'tasks.result': 'Result: ',
  'tasks.stop': '⏹ Stop',
  'tasks.stopped': 'Stop requested',
  'tasks.resume': 'Follow up',
  'tasks.resuming': 'Resuming…',
  'tasks.resumePlaceholder': 'Type a follow-up (continues this subagent with its context)…',
  'tasks.resumeEmpty': 'Follow-up cannot be empty',
  'tasks.resumed': 'Subagent continued and returned a result',
  'tasks.resumeFailed': 'Resume failed: {msg}',
  'tasks.notResumable': 'This subagent cannot be resumed (no runtime context)',
};
function t(key, vars) {
  const lang = state.language === 'en' ? I18N_EN : I18N_ZH;
  let s = lang[key] || I18N_ZH[key] || key;
  if (vars) for (const k of Object.keys(vars)) s = s.replace(new RegExp(`\\{${k}\\}`, 'g'), String(vars[k]));
  return s;
}
/** 应用语言：<html lang> + 静态 data-i18n 文案 + 动态文案重渲染（状态/composer/详情等） */
function applyLanguage(lang) {
  state.language = lang === 'en' ? 'en' : 'zh';
  state._langInitialized = true;
  document.documentElement.lang = state.language === 'en' ? 'en' : 'zh-CN';
  document.querySelectorAll('[data-i18n]').forEach((n) => { n.textContent = t(n.dataset.i18n); });
  document.querySelectorAll('[data-i18n-placeholder]').forEach((n) => { n.placeholder = t(n.dataset.i18nPlaceholder); });
  document.querySelectorAll('[data-i18n-title]').forEach((n) => { n.title = t(n.dataset.i18nTitle); });
  document.querySelectorAll('[data-i18n-aria-label]').forEach((n) => { n.setAttribute('aria-label', t(n.dataset.i18nAriaLabel)); });
  const scrollBtn = $('#btn-scroll-bottom');
  if (scrollBtn) scrollBtn.setAttribute('aria-label', t('shortcut.scrollBottom'));
  updateStatusText();
  updateComposer();
  updateDetails();
  renderSessionList();
  renderPermissionPop();
  updateComposerMeta();
  renderThemeOptions(state.status?.webTheme || getStoredTheme() || 'system');
  renderShortcutsSettings();
  renderLangOptions(); // 设置 · 通用语言分段（中文/English，与主题分段同风格）
  if ($('#session-switch-modal') && !$('#session-switch-modal').classList.contains('hidden')) {
    renderSessionSwitch({ preserveSelection: true });
  }
  const aboutLang = $('#about-language');
  if (aboutLang) aboutLang.textContent = state.language === 'en' ? 'English' : '中文';
  return state.language;
}

/** 设置 · 通用语言分段（中文/English，主题 seg-group 同风格，点击即切换+落盘） */
function renderLangOptions() {
  const box = $('#lang-options');
  if (!box) return;
  box.innerHTML = '';
  [['zh', '中文'], ['en', 'English']].forEach(([v, label]) => {
    const b = el('button', 'seg-btn' + (state.language === v ? ' active' : ''), label);
    b.type = 'button';
    b.addEventListener('click', () => {
      if (state.language === v) return;
      const prev = state.language;
      applyLanguage(v);
      api('/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ language: v }),
      }).catch((err) => {
        applyLanguage(prev);
        notify(t('err.lang', { msg: err.message }), 'error');
      });
    });
    box.appendChild(b);
  });
}

function setEmptyState(empty) {
  $('#app').classList.toggle('empty-session', empty);
  updateInputPlaceholder();
}

/** 输入框 placeholder：运行中显示「运行中 · Enter 排队 · ⌘/Ctrl+Enter 打断」（含排队数），
 *  直到当前消息结束（run.end）恢复「随心输入」。 */
function updateInputPlaceholder() {
  const input = $('#input');
  if (!input) return;
  const queued = state.messageQueue.length + (state.steerText ? 1 : 0);
  if (sessionRunning()) {
    input.placeholder = queued
      ? t('composer.runningQueued', { n: queued })
      : t('composer.running');
  } else {
    input.placeholder = t('composer.input');
  }
}

/* ---------------- Markdown 渲染 ---------------- */
function mdInline(src) {
  let s = esc(src);
  // 代码优先（避免代码里的标记被处理）
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = s
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/\*([^*\n]+)\*/g, '<em>$1</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[+i]}</code>`);
}

/** 逐块渲染 markdown（围栏代码块 / 表格保持原样，行内做 inline 处理）。
 *  优先走 markstream（web/markdown-renderer.js：流式 AST + diff 围栏），
 *  vendor.js 未加载时回退到下方手写实现，保证页面不因渲染器缺失而白屏。 */
function mdToHtml(text, opts) {
  if (window.OmniMarkdown && window.OmniMarkdown.render) {
    return window.OmniMarkdown.render(text, opts || {});
  }
  return legacyMdToHtml(text);
}

/** 旧手写渲染器（回退路径，非主路径） */
function legacyMdToHtml(text) {
  const lines = text.split('\n');
  const out = [];
  let inCode = false, codeLang = '', codeBuf = [];
  let inTable = false, tableBuf = [];
  let listType = null; // 'ul' | 'ol'

  const flushCode = () => {
    if (codeBuf.length) {
      out.push(`<pre><code>${esc(codeBuf.join('\n'))}</code></pre>`);
      codeBuf = [];
    }
  };
  const flushTable = () => {
    if (tableBuf.length < 3) { tableBuf = []; inTable = false; return; }
    const rows = tableBuf.map((r) =>
      r.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim())
    );
    const head = rows[0];
    const align = rows[1] || [];
    const aligns = align.map((a) =>
      /^:?-+:?$/.test(a) ? (a.startsWith(':') && a.endsWith(':') ? 'center' : a.endsWith(':') ? 'right' : 'left') : ''
    );
    const data = rows.slice(2);
    let h = '<div class="md-table-wrap"><table><thead><tr>';
    head.forEach((c, i) => { h += `<th style="text-align:${aligns[i] || 'left'}">${mdInline(c)}</th>`; });
    h += '</tr></thead><tbody>';
    data.forEach((r) => {
      h += '<tr>';
      r.forEach((c, i) => {
        const t = c.startsWith('[x]') ? '<span class="task-done">☑</span> ' + mdInline(c.slice(3))
          : c.startsWith('[ ]') ? '☐ ' + mdInline(c.slice(3)) : mdInline(c);
        h += `<td style="text-align:${aligns[i] || 'left'}">${t}</td>`;
      });
      h += '</tr>';
    });
    out.push(h + '</tbody></table></div>');
    tableBuf = [];
    inTable = false;
  };

  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.startsWith('```')) {
      if (inCode) { flushCode(); inCode = false; codeLang = ''; }
      else { flushTable(); inCode = true; codeLang = line.slice(3).trim(); }
      continue;
    }
    if (inCode) { codeBuf.push(raw); continue; }

    // 表格
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[lines.indexOf(raw) + 1] || '')) {
      flushCode(); listType = null;
      inTable = true; tableBuf.push(line); continue;
    }
    if (inTable) {
      if (/^\s*\|/.test(line)) { tableBuf.push(line); continue; }
      flushTable();
    }

    // 标题
    if (/^#{1,6}\s/.test(line)) {
      const level = line.match(/^#+/)[0].length;
      out.push(`<h${level}>${mdInline(line.replace(/^#+\s*/, ''))}</h${level}>`);
      listType = null; continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr>'); listType = null; continue; }
    if (/^>\s?/.test(line)) {
      const inner = line.replace(/^>\s?/, '');
      out.push(`<blockquote>${mdInline(inner)}</blockquote>`);
      listType = null; continue;
    }
    // 列表
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul) {
      flushCode();
      if (listType !== 'ul') { if (listType) out.push(`</${listType}>`); out.push('<ul>'); listType = 'ul'; }
      out.push(`<li>${mdInline(ul[1])}</li>`); continue;
    }
    if (ol) {
      flushCode();
      if (listType !== 'ol') { if (listType) out.push(`</${listType}>`); out.push('<ol>'); listType = 'ol'; }
      out.push(`<li>${mdInline(ol[1])}</li>`); continue;
    }
    if (listType) { out.push(`</${listType}>`); listType = null; }

    if (line.trim() === '') { out.push('<p></p>'); continue; }
    out.push(`<p>${mdInline(line)}</p>`);
  }
  flushCode(); flushTable();
  if (listType) out.push(`</${listType}>`);
  return out.join('\n');
}

/* ---------------- 消息流渲染 ---------------- */
const msgList = () => $('#messages');
/** 滚动容器：.scroll-body（#messages 是它的 flex 子元素，自身不滚动） */
const _scrollBody = () => document.querySelector('.scroll-body');

function makeBlock(type, sessionId) {
  const id = `${sessionId}-${type}-${Math.random().toString(36).slice(2, 8)}-${Date.now().toString(36)}`;
  const b = { id, type, sessionId };
  state.blocks.set(id, b);
  return b;
}

let _scrollRaf = null;
let _progScrollTimer = null;
let _isProgrammaticScroll = false;
let _suppressScroll = false;

function cancelProgrammaticScroll() {
  _isProgrammaticScroll = false;
  if (_progScrollTimer) { clearTimeout(_progScrollTimer); _progScrollTimer = null; }
  if (_scrollRaf) { cancelAnimationFrame(_scrollRaf); _scrollRaf = null; }
}

/** 悬浮回到底部按钮显隐：非空会话 + 未跟随 + 距底部 > 160px 时显示 */
function updateScrollBottomBtn() {
  const btn = $('#btn-scroll-bottom');
  const sb = _scrollBody();
  if (!btn || !sb) return;
  const dist = sb.scrollHeight - sb.scrollTop - sb.clientHeight;
  const show = !$('#app').classList.contains('empty-session') && !state.autoFollow && dist > 160;
  btn.classList.toggle('visible', show);
  btn.setAttribute('aria-hidden', show ? 'false' : 'true');
  btn.tabIndex = show ? 0 : -1;
}

// 滚动到底部：force = 无条件滚；否则只在 autoFollow 态滚（用户上滚后暂停跟随）
function scrollBottom(force) {
  if (_suppressScroll) return;
  const sb = _scrollBody();
  if (!sb) return;
  if (force) state.autoFollow = true;
  if (state.autoFollow) {
    _isProgrammaticScroll = true;
    if (_progScrollTimer) { clearTimeout(_progScrollTimer); _progScrollTimer = null; }
    sb.scrollTop = sb.scrollHeight;
    if (_scrollRaf) cancelAnimationFrame(_scrollRaf);
    _scrollRaf = requestAnimationFrame(() => {
      _scrollRaf = null;
      if (sb && state.autoFollow && !_suppressScroll) {
        sb.scrollTop = sb.scrollHeight;
      }
      if (_progScrollTimer) clearTimeout(_progScrollTimer);
      _progScrollTimer = setTimeout(() => {
        _progScrollTimer = null;
        _isProgrammaticScroll = false;
        updateScrollBottomBtn();
      }, 80);
    });
  }
  updateScrollBottomBtn();
}
// scroll 事件：检测用户手动上滚 / 拖动滚动条 / 回底——上滚立即暂停自动跟随，回底恢复
function initScrollFollow() {
  const sb = _scrollBody();
  if (!sb) return;

  // 监听鼠标真实滚轮：任意明显向上滚即立刻停止跟随，防止流式输出抢回底部
  sb.addEventListener('wheel', (e) => {
    if (e.deltaY < -2) {
      state.autoFollow = false;
      cancelProgrammaticScroll();
      updateScrollBottomBtn();
    } else if (e.deltaY > 2) {
      const dist = sb.scrollHeight - sb.scrollTop - sb.clientHeight;
      if (dist < 60) {
        state.autoFollow = true;
        updateScrollBottomBtn();
      }
    }
  }, { passive: true });

  // 按住滚动条或滚动容器背景拖动时立即暂停跟随
  sb.addEventListener('pointerdown', (e) => {
    const r = sb.getBoundingClientRect();
    if (e.target === sb || e.clientX >= r.right - 20) {
      state.autoFollow = false;
      cancelProgrammaticScroll();
      updateScrollBottomBtn();
    }
  }, { passive: true });

  // 监听触摸滑动
  let touchStartY = 0;
  sb.addEventListener('touchstart', (e) => {
    if (e.touches && e.touches[0]) touchStartY = e.touches[0].clientY;
  }, { passive: true });
  sb.addEventListener('touchmove', (e) => {
    if (e.touches && e.touches[0]) {
      const delta = e.touches[0].clientY - touchStartY;
      if (delta > 10) {
        state.autoFollow = false;
        cancelProgrammaticScroll();
        updateScrollBottomBtn();
      } else if (delta < -10) {
        const dist = sb.scrollHeight - sb.scrollTop - sb.clientHeight;
        if (dist < 60) {
          state.autoFollow = true;
          updateScrollBottomBtn();
        }
      }
    }
  }, { passive: true });

  // 原生 scroll 事件兜底（过滤程序化滚动）
  sb.addEventListener('scroll', () => {
    if (_isProgrammaticScroll) return;
    const dist = sb.scrollHeight - sb.scrollTop - sb.clientHeight;
    if (dist <= 40) {
      state.autoFollow = true;
    } else if (dist > 120) {
      state.autoFollow = false;
    }
    updateScrollBottomBtn();
  }, { passive: true });

  $('#btn-scroll-bottom')?.addEventListener('click', () => {
    state.autoFollow = true;
    _isProgrammaticScroll = true;
    if (_progScrollTimer) clearTimeout(_progScrollTimer);
    if (typeof sb.scrollTo === 'function') sb.scrollTo({ top: sb.scrollHeight, behavior: 'smooth' });
    else sb.scrollTop = sb.scrollHeight;
    $('#btn-scroll-bottom')?.classList.remove('visible');
    _progScrollTimer = setTimeout(() => {
      _progScrollTimer = null;
      _isProgrammaticScroll = false;
      updateScrollBottomBtn();
    }, 500);
  });
}

/* ---------------- 消息操作按钮（复制 / 重新编写 / 重试；图标按钮，悬停显示） ----------------
 * 用户消息：复制 + 重新编写（把原文带回输入框）；助手消息：复制 + 重试（重发前一条用户消息）。
 * 按钮放 `.msg-actions` 容器（bubble/md-body 之后），CSS 悬停显示；助手按钮在 md-body
 * 外的兄弟节点——流式重绘只清 innerHTML 不影响按钮。 */
function msgIconButton(title, svgInner, onClick) {
  const btn = el('button', 'msg-action-btn');
  btn.type = 'button';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.innerHTML = svgInner;
  btn.appendChild(svg);
  btn.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return btn;
}

/* 复制图标（两层矩形） */
const SVG_ICON_COPY =
  '<rect x="9" y="9" width="11" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10" fill="none" stroke="currentColor" stroke-width="2"/>';
/* 重新编写图标（铅笔） */
const SVG_ICON_EDIT =
  '<path d="M17 3l4 4L8 20l-5 1 1-5L17 3z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/>';
/* 重试图标（循环箭头） */
const SVG_ICON_RETRY =
  '<path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
const SVG_ICON_FORK =
  '<circle cx="6" cy="5" r="2.2" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="18" cy="5" r="2.2" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="19" r="2.2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M6 7.5v2A4.5 4.5 0 0 0 10.5 14h3A4.5 4.5 0 0 0 18 9.5v-2M12 14v2.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>';

/* 消息版本切换（DeepSeek BranchSwitcher 对等）：同组兄弟版本 >1 时显示 ‹ 1 / N › */
function branchSwitcher(sessionId, branch) {
  if (!branch || !Array.isArray(branch.siblings) || branch.siblings.length <= 1) return null;
  const idx = Number.isInteger(branch.index) ? branch.index : 0;
  const total = branch.siblings.length;
  const box = el('div', 'branch-switcher');
  box.setAttribute('aria-label', t('msg.versions'));
  box.dataset.branchId = branch.id || '';
  const mkArrow = (dir, disabled, target) => {
    const btn = el('button', 'branch-nav');
    btn.type = 'button';
    const label = dir < 0 ? t('msg.prevVersion') : t('msg.nextVersion');
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.disabled = disabled;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.innerHTML = dir < 0
      ? '<path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>'
      : '<path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>';
    btn.appendChild(svg);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!btn.disabled && target) void selectBranchVersion(sessionId, target);
    });
    return btn;
  };
  box.appendChild(mkArrow(-1, idx <= 0, branch.siblings[idx - 1]));
  box.appendChild(el('span', 'branch-count', `${idx + 1} / ${total}`));
  box.appendChild(mkArrow(1, idx >= total - 1, branch.siblings[idx + 1]));
  return box;
}
async function selectBranchVersion(sessionId, targetId) {
  if (sessionRunning() || state._sending) return;
  try {
    await api(`/api/sessions/${sessionId}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ selectBranch: targetId }),
    });
    if (state.session === sessionId) {
      state.historyCache = null;
      await renderSessionHistory(sessionId);
    }
  } catch (e) {
    notify(t('send.failed', { msg: e.message }), 'error');
  }
}

/* 助手消息块（流式光标：打字机效果，注入 span 到最后一个文本块末尾，与字符同行） */
/** DeepSeek 对等：把正文里的 [citation:N] 渲染为可点击来源角标（找不到来源的直接去掉，对齐 chat-demo parse.ts） */
function decorateCitationMarkers(root, sources) {
  if (!root) return;
  const list = Array.isArray(sources) ? sources : [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest('code, pre, .citation-badge')) return NodeFilter.FILTER_REJECT;
      return node.nodeValue && node.nodeValue.includes('[citation:') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  const targets = [];
  while (walker.nextNode()) targets.push(walker.currentNode);
  for (const node of targets) {
    const text = node.nodeValue || '';
    const re = /\[citation:(\d+)\]/g;
    let last = 0;
    let m;
    let frag = null;
    while ((m = re.exec(text))) {
      const index = Number(m[1]);
      const source = list[index - 1];
      if (!frag) frag = document.createDocumentFragment();
      if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (source) {
        const badge = document.createElement('span');
        badge.className = 'citation-badge';
        badge.dataset.citation = String(index);
        badge.setAttribute('role', 'link');
        badge.tabIndex = 0;
        badge.textContent = String(index);
        badge.title = source.title ? `${source.title}\n${source.url}` : String(source.url || '');
        const open = (e) => {
          e.preventDefault();
          e.stopPropagation();
          try { window.open(source.url, '_blank', 'noopener,noreferrer'); } catch { /* ignore */ }
        };
        badge.addEventListener('click', open);
        badge.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); });
        frag.appendChild(badge);
      }
      last = m.index + m[0].length;
    }
    if (frag) {
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      node.parentNode.replaceChild(frag, node);
    }
  }
}

function assistantBlock(sessionId, opts) {
  setEmptyState(false);
  const priorArea = currentReplyArea;
  if (currentReplyArea) closeLiveReplyArea({ streaming: false, hasResponse: true });
  const b = makeBlock('assistant', sessionId);
  const wrap = el('div', 'msg assistant');
  wrap._rawText = '';
  if (opts && typeof opts.messageIndex === 'number') wrap.dataset.msgIndex = String(opts.messageIndex);
  const body = el('div', 'md-body');
  wrap.appendChild(body);
  // 操作按钮（DeepSeek 对等）：复制 + 重新生成（不覆盖旧回答的源码语义 -> 截断当前会话到该问题并重跑）。
  // 流式期间不挂载；run.end / 历史加载时由 showActions() 挂载。历史消息逐条挂载，流式仅终答挂载。
  const actions = el('div', 'msg-actions');
  const branchBox = branchSwitcher(sessionId, opts?.branch);
  if (branchBox) actions.appendChild(branchBox);
  actions.appendChild(msgIconButton(t('msg.copy'), SVG_ICON_COPY, () => copyText(b._text || '')));
  actions.appendChild(msgIconButton(t('msg.regenerate'), SVG_ICON_RETRY, () => regenerateMessage(wrap)));
  b.showActions = () => {
    if (actions.parentNode || !actions.children.length) return;
    wrap.appendChild(actions);
    scrollBottom();
  };
  // 继续生成（DeepSeek 「继续生成」对等）：只挂在最后一条有正文的回答下方；点击后服务端
  // 以当前回答为 prefix 追加续写（continue.start 事件会复用本块继续流式渲染）。
  let continueBtn = null;
  b.enableContinue = () => {
    if (continueBtn?.isConnected || !String(b._text || '').trim()) return;
    continueBtn = document.createElement('button');
    continueBtn.type = 'button';
    continueBtn.className = 'continue-button';
    continueBtn.textContent = t('msg.continue');
    continueBtn.addEventListener('click', (e) => { e.stopPropagation(); void continueMessage(wrap); });
    wrap.appendChild(continueBtn);
    scrollBottom();
  };
  lastAnswerBlock = b; // 记录最近一个回答块：run.end / error / cancel / 历史加载时对它挂按钮
  msgList().appendChild(wrap);
  b._el = wrap;
  b._streaming = true; // paint 时向最后一个文本块末尾注入 .stream-cursor span
  b.stopCursor = () => {
    if (!b._streaming) return;
    b._streaming = false;
    b.paint(); // 重绘：移除光标 span
  };
  b._text = '';
  b._body = body;
  b._dirty = false;
  b._actions = actions;
  b._sources = Array.isArray(opts?.sources) ? opts.sources.slice() : (priorArea?.sources ? priorArea.sources.slice() : []);
  b.setSources = (list) => {
    b._sources = Array.isArray(list) ? list.slice() : [];
    if (b._text && !b._streaming) b.paint();
  };
  b.paint = () => {
    wrap._rawText = b._text || '';
    body.innerHTML = mdToHtml(b._text, { final: !b._streaming });
    decorateCitationMarkers(body, b._sources);
    if (b._streaming) appendStreamCursor(body);
    scrollBottom();
  };
  return b;
}

/* 终答揭示：轮次结束（run.end / error / cancel）或历史加载后，把拷贝/重新处理按钮挂到
 * 最后一个回答块上（中间思考/工具段落不挂）。showActions 幂等，重复调用无副作用。 */
function revealLastAnswer() {
  if (lastAnswerBlock) { lastAnswerBlock.showActions(); lastAnswerBlock.enableContinue?.(); lastAnswerBlock = null; }
}

/** 流式光标：在最后一个有内容的文本块末尾注入内联竖条 span（打字机效果，
 *  与最后一个字符同行、随流式移动）。光标是真实 span（不是 ::after 伪元素——
 *  ::after 位于 md-body 末尾 = 最后一个块级 </p> 之后，会落到下一行） */
function appendStreamCursor(body) {
  body.querySelectorAll('.stream-cursor').forEach((c) => c.remove());
  const blocks = [...body.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote, td, code, pre')];
  const cur = document.createElement('span');
  cur.className = 'stream-cursor';
  if (blocks.length > 0) blocks[blocks.length - 1].appendChild(cur);
  else body.appendChild(cur);
}

/* 用户消息块（可选附件：图片缩略图 / 文件标签，随后接正文文本） */
/* ---------------- DeepSeek chat-demo MessageFile 对等：消息附件卡片（图片缩略图/文件卡/失败态/点击预览） ---------------- */
function attachmentExt(a) {
  const m = /\.([a-zA-Z0-9]+)$/.exec(a.name || '');
  if (m && m[1]) return m[1].slice(0, 4).toUpperCase();
  return a.kind === 'text' ? 'TXT' : a.kind === 'path' ? 'FILE' : 'IMG';
}
function renderMessageAttachment(a) {
  if (a.kind === 'image') {
    const card = el('button', 'attach-thumb' + (a.dataUrl ? '' : ' failed'));
    card.type = 'button';
    card.dataset.kind = 'image';
    card.dataset.status = a.dataUrl ? 'done' : 'error';
    card.title = a.name || t('attach.image');
    card.setAttribute('aria-label', a.name || t('attach.image'));
    if (a.dataUrl) {
      const img = document.createElement('img');
      img.src = a.dataUrl;
      img.alt = a.name || t('attach.image');
      img.addEventListener('error', () => {
        card.classList.add('failed');
        card.dataset.status = 'error';
        img.remove();
        if (!card.querySelector('.attach-thumb-fallback')) card.appendChild(el('span', 'attach-thumb-fallback', '🖼'));
      });
      card.appendChild(img);
    } else {
      card.appendChild(el('span', 'attach-thumb-fallback', '🖼'));
    }
    card.addEventListener('click', () => previewAttachment(a));
    return card;
  }
  const card = el('button', 'attach-card');
  card.type = 'button';
  card.dataset.kind = a.kind || 'path';
  card.dataset.status = 'done';
  card.title = a.name || '';
  card.appendChild(el('span', 'attach-card-ext', attachmentExt(a)));
  const info = el('span', 'attach-card-info');
  info.appendChild(el('span', 'attach-card-name', a.name || t('attach.image')));
  const meta = a.size
    ? formatFileSize(a.size)
    : a.kind === 'text' && typeof a.content === 'string'
      ? formatFileSize(a.content.length)
      : t('attach.path');
  if (meta) info.appendChild(el('span', 'attach-card-meta', meta));
  card.appendChild(info);
  card.addEventListener('click', () => previewAttachment(a));
  return card;
}

function userBlock(sessionId, text, attachments, opts) {
  setEmptyState(false);
  const b = makeBlock('user', sessionId);
  b._text = text || '';
  const wrap = el('div', 'msg user');
  wrap.dataset.rawText = text || '';
  wrap._attachments = Array.isArray(attachments) ? attachments : [];
  const msgIndex = opts && typeof opts.messageIndex === 'number' ? opts.messageIndex : null;
  if (msgIndex !== null) wrap.dataset.msgIndex = String(msgIndex);
  const bubble = el('div', 'bubble');
  if (attachments && attachments.length) {
    const row = el('div', 'bubble-attachments' + (attachments.some((a) => a.kind !== 'image') ? ' has-files' : ''));
    attachments.forEach((a) => row.appendChild(renderMessageAttachment(a)));
    bubble.appendChild(row);
  }
  if (text) bubble.appendChild(document.createTextNode(text));
  wrap.appendChild(bubble);
  // 操作按钮（DeepSeek 对等）：复制 + 编辑消息（历史消息行内编辑后从该条重新分支；
  // 刚发送尚未入历史的乐观气泡沿用回填输入框行为）
  const actions = el('div', 'msg-actions');
  const branchBox = branchSwitcher(sessionId, opts?.branch);
  if (branchBox) actions.appendChild(branchBox);
  actions.appendChild(msgIconButton(t('msg.copy'), SVG_ICON_COPY, () => copyText(text || '')));
  actions.appendChild(msgIconButton(msgIndex !== null ? t('msg.edit') : t('msg.rewrite'), SVG_ICON_EDIT, () => {
    if (msgIndex !== null) { startUserEdit(wrap, b, msgIndex); return; }
    input.value = text || '';
    autoResize();
    input.focus();
    // 光标移到结尾（编辑整段原文）
    try { input.setSelectionRange(input.value.length, input.value.length); } catch { /* ignore */ }
  }));
  if (msgIndex !== null) {
    actions.appendChild(msgIconButton(t('msg.fork'), SVG_ICON_FORK, () => { void forkFromMessageIndex(sessionId, msgIndex); }));
  }
  wrap.appendChild(actions);
  msgList().appendChild(wrap);
  b._el = wrap;
  if (!_suppressScroll && !opts?.noScroll) {
    state.autoFollow = true; // 用户发消息 → 恢复跟随
    scrollBottom(true);
  }
  return b;
}

/* ---------------- DeepSeek 对等：消息级编辑 / 重新生成 ----------------
 * 编辑提问：替换该用户消息并从该条截断后续对话重新发送（服务端编辑内存/JSONL 会话文件后重跑）。
 * 重新生成：保留用户消息，截断其后的回答与后续轮次，重新请求该问题。 */
function removeFromNode(node) {
  let n = node;
  while (n) {
    const next = n.nextSibling;
    n.remove();
    n = next;
  }
}
function findPrevUserWrap(wrap) {
  let n = wrap.previousElementSibling;
  while (n) {
    if (n.classList && n.classList.contains('msg') && n.classList.contains('user')) return n;
    n = n.previousElementSibling;
  }
  return null;
}
function resetTurnRunState(sessionId) {
  state.runningSessions.add(sessionId);
  state._localRunning.add(sessionId);
  state.turnUsages = [];
  state.turnTokens = { prompt: 0, completion: 0, cached: 0, costUsd: 0 };
  state.turnLlmMs = 0;
  state.turnGenMs = 0;
  state.turnFirstTokenSum = 0;
  state.turnFirstTokenCount = 0;
  currentTools.clear();
  currentAssistant = null;
  lastAnswerBlock = null;
  updateComposer();
  updateStatusText();
}

/** 继续生成（DeepSeek chat-demo continueReply 对等）：仅最后一条助手回答可调用；
 *  服务端返回 continue.start（替换当前回答块并预填前缀）→ answer.chunk 追加续写。 */
async function continueMessage(wrap) {
  if (sessionRunning() || state._sending || !state.session) return;
  const sid = state.session;
  const idxRaw = wrap?.dataset?.msgIndex;
  const idx = idxRaw !== undefined && idxRaw !== '' ? Number(idxRaw) : NaN;
  const continueIndex = Number.isInteger(idx) ? idx : 'last';
  resetTurnRunState(sid);
  scrollBottom();
  try {
    await api(`/api/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: crypto.randomUUID(), continueIndex }),
    });
  } catch (e) {
    state.runningSessions.delete(sid);
    state._localRunning.delete(sid);
    notify(t('send.failed', { msg: e.message }), 'error');
    await renderSessionHistory(sid).catch(() => {});
    updateComposer();
    updateStatusText();
  }
}

async function regenerateMessage(wrap) {
  if (sessionRunning() || state._sending || !state.session) return;
  const userWrap = findPrevUserWrap(wrap);
  if (!userWrap) return;
  const sid = state.session;
  const cache = state.historyCache && state.historyCache.id === sid ? state.historyCache : null;
  let regen = true;
  if (wrap.dataset.msgIndex !== undefined && cache?.data?.messages) {
    const assistantIdx = Number(wrap.dataset.msgIndex);
    const msgs = cache.data.messages;
    if (Number.isInteger(assistantIdx) && msgs[assistantIdx]?.role === 'assistant') {
      regen = assistantIdx;
      let userIdx = -1;
      for (let i = assistantIdx - 1; i >= 0; i--) { if (msgs[i]?.role === 'user') { userIdx = i; break; } }
      if (userIdx >= 0) cache.data.messages = msgs.slice(0, userIdx + 1);
    } else {
      for (let i = msgs.length - 1; i >= 0; i--) { if (msgs[i]?.role === 'user') { cache.data.messages = msgs.slice(0, i + 1); break; } }
    }
  }
  removeFromNode(userWrap.nextSibling); // 移除旧思考/工具/回答/后续轮次，保留用户消息
  resetTurnRunState(sid);
  if (currentThinking) { currentThinking.finish(); currentThinking = null; }
  currentReplyArea = null;
  currentThinking = startLiveThinking(sid);
  scrollBottom();
  try {
    await api(`/api/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: crypto.randomUUID(), regenerate: regen }),
    });
  } catch (e) {
    state.runningSessions.delete(sid);
    state._localRunning.delete(sid);
    if (currentThinking) { currentThinking.finish(); currentThinking = null; }
    notify(t('send.failed', { msg: e.message }), 'error');
    await renderSessionHistory(sid).catch(() => {});
    updateComposer();
    updateStatusText();
  }
}

async function submitEditedMessage(wrap, text, msgIndex, attachments) {
  if (sessionRunning() || state._sending || !state.session) return;
  const sid = state.session;
  const cache = state.historyCache && state.historyCache.id === sid ? state.historyCache : null;
  if (cache?.data?.messages && Number.isInteger(msgIndex)) {
    cache.data.messages = cache.data.messages.slice(0, msgIndex);
  }
  const atts = Array.isArray(attachments) ? attachments.map((a) => ({ ...a, id: a.id || attachId() })) : [];
  removeFromNode(wrap);
  if (currentThinking) { currentThinking.finish(); currentThinking = null; }
  currentReplyArea = null;
  state._sending = true;
  try {
    const optimisticUser = userBlock(sid, text, atts);
    currentThinking = startLiveThinking(sid);
    resetTurnRunState(sid);
    state._pendingUserText = text;
    scrollBottom();
    await api(`/api/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId: crypto.randomUUID(), text, editIndex: msgIndex }),
    });
  } catch (e) {
    state.runningSessions.delete(sid);
    state._localRunning.delete(sid);
    state._pendingUserText = null;
    if (currentThinking) { currentThinking.finish(); currentThinking = null; }
    notify(t('send.failed', { msg: e.message }), 'error');
    await renderSessionHistory(sid).catch(() => {});
    updateComposer();
    updateStatusText();
  } finally {
    state._sending = false;
  }
}

function startUserEdit(wrap, b, msgIndex) {
  if (sessionRunning() || state._sending) return;
  const existing = wrap.querySelector('.msg-edit');
  if (existing) { existing.querySelector('textarea')?.focus(); return; }
  const bubble = wrap.querySelector('.bubble');
  const actions = wrap.querySelector('.msg-actions');
  if (!bubble || !actions) return;
  bubble.classList.add('hidden');
  actions.classList.add('hidden');
  const editor = el('div', 'msg-edit');
  const ta = document.createElement('textarea');
  ta.className = 'msg-edit-input';
  ta.value = wrap.dataset.rawText || '';
  ta.rows = 1;
  ta.setAttribute('aria-label', t('msg.edit'));
  const fit = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 202) + 'px'; };
  ta.addEventListener('input', fit);
  const row = el('div', 'msg-edit-actions');
  const cancel = el('button', 'secondary-button', t('msg.cancel'));
  cancel.type = 'button';
  const send = el('button', 'primary-button', t('msg.send'));
  send.type = 'button';
  const close = () => {
    editor.remove();
    bubble.classList.remove('hidden');
    actions.classList.remove('hidden');
  };
  cancel.addEventListener('click', close);
  const submit = () => {
    const text = ta.value.trim();
    const hasFiles = Array.isArray(wrap._attachments) && wrap._attachments.length > 0;
    if (!text && !hasFiles) return;
    void submitEditedMessage(wrap, text, msgIndex, wrap._attachments);
  };
  send.addEventListener('click', submit);
  ta.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey) { e.preventDefault(); submit(); }
  });
  row.appendChild(cancel);
  row.appendChild(send);
  editor.appendChild(ta);
  editor.appendChild(row);
  wrap.appendChild(editor);
  fit();
  ta.focus();
  try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* ignore */ }
}

/* ---------------- 附件（+ 选择器 / 拖拽；图片压缩 / 文本截断 / 路径占位） ---------------- */
const TEXT_EXT = /\.(md|txt|json|js|mjs|cjs|ts|tsx|jsx|py|go|rs|rb|java|c|h|cpp|hpp|cs|sh|bash|zsh|yml|yaml|toml|ini|cfg|xml|html|css|scss|sql|csv|log|env|conf|gitignore|dockerfile)$/i;
const IMAGE_MAX_BYTES = 4 * 1024 * 1024; // 单图上限（D5）
const ATTACH_TEXT_MAX = 30 * 1024; // 文本附件注入上限（D6，同 preloadMaxBytes）
let _attachSeq = 0;
function attachId() { return 'a' + Date.now().toString(36) + (++_attachSeq); }
function formatFileSize(n) {
  if (!n) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function isTextFile(file) {
  if (file.type && file.type.startsWith('text/')) return true;
  if (TEXT_EXT.test(file.name)) return true;
  return false;
}
/** 当前模型是否支持图片（D7）：models 表无 capabilities 时按支持处理 */
function modelSupportsImage() {
  const st = state.status || {};
  const m = (st.models || []).find((x) => x.name === st.model);
  if (!m || !m.capabilities) return true;
  const mods = m.capabilities.modalities || [];
  return mods.includes('image') || mods.includes('input_image');
}
/** 图片压缩：canvas 等比缩放长边 ≤1024（PNG 带透明保留 PNG，其余 JPEG 0.85） */
function compressImage(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const MAX = 1024;
      const scale = Math.min(1, MAX / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      const isPng = file.type === 'image/png';
      resolve(canvas.toDataURL(isPng ? 'image/png' : 'image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
    img.src = url;
  });
}
/** 处理选中的文件（+ 按钮 / 拖拽共用）：图片→压缩 dataUrl，文本→注入内容，其它→路径占位 */
async function handleAttachFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length) return;
  for (const file of files) {
    if (file.type.startsWith('image/')) {
      if (!modelSupportsImage()) {
        notify(t('attach.modelNoImage', { name: file.name }), 'info');
      }
      if (file.size > IMAGE_MAX_BYTES) {
        notify(t('attach.imageTooLarge', { name: file.name }), 'error');
        continue;
      }
      const dataUrl = await compressImage(file);
      if (!dataUrl) { notify(t('err.readImage', { name: file.name }), 'error'); continue; }
      state.attachments.push({ id: attachId(), kind: 'image', name: file.name, size: file.size, dataUrl });
    } else if (isTextFile(file)) {
      let content = '';
      try { content = await file.text(); } catch { content = ''; }
      if (!content) { state.attachments.push({ id: attachId(), kind: 'path', name: file.name, size: file.size }); continue; }
      if (content.length > ATTACH_TEXT_MAX) content = content.slice(0, ATTACH_TEXT_MAX) + '\n' + t('attach.truncated');
      state.attachments.push({ id: attachId(), kind: 'text', name: file.name, size: file.size, content });
    } else {
      state.attachments.push({ id: attachId(), kind: 'path', name: file.name, size: file.size });
    }
  }
  renderAttachList();
  updateComposer();
}
/** 附件条渲染（输入框上方）：图片缩略图 / 名称+大小，每条 × 移除 */
function renderAttachList() {
  const list = $('#attach-list');
  if (!list) return;
  const atts = state.attachments;
  if (!atts.length) { list.classList.add('hidden'); list.innerHTML = ''; return; }
  list.classList.remove('hidden');
  list.innerHTML = '';
  atts.forEach((a) => {
    const chip = el('div', 'attach-chip' + (a.kind === 'image' ? ' is-image' : ''));
    const preview = el('button', 'attach-preview');
    preview.type = 'button';
    preview.title = state.language === 'en' ? 'Preview attachment' : '点击预览附件';
    preview.addEventListener('click', () => previewAttachment(a));
    if (a.kind === 'image') {
      const img = document.createElement('img');
      img.src = a.dataUrl; img.alt = a.name;
      preview.appendChild(img);
    }
    const meta = el('div', 'attach-meta');
    meta.appendChild(el('span', 'attach-name', a.name));
    if (a.size) meta.appendChild(el('span', 'attach-size', formatFileSize(a.size)));
    preview.appendChild(meta);
    chip.appendChild(preview);
    const rm = el('button', 'attach-remove', '×');
    rm.type = 'button';
    rm.title = t('attach.remove');
    rm.addEventListener('click', () => {
      state.attachments = state.attachments.filter((x) => x.id !== a.id);
      renderAttachList();
      updateComposer();
    });
    chip.appendChild(rm);
    list.appendChild(chip);
  });
}
function closeAttachmentPreview() {
  $('#attachment-preview').classList.add('hidden');
  $('#attachment-preview-body').replaceChildren();
  input.focus();
}
function previewAttachment(attachment) {
  const body = $('#attachment-preview-body');
  body.replaceChildren();
  $('#attachment-preview-title').textContent = attachment.name;
  if (attachment.kind === 'image') {
    const image = document.createElement('img');
    image.src = attachment.dataUrl; image.alt = attachment.name;
    body.appendChild(image);
  } else body.appendChild(el('pre', '', attachment.content || attachment.name));
  if (desktopMode) { applyDesktopCompact(false); desktop?.expandBotWindow?.(); }
  $('#attachment-preview').classList.remove('hidden');
  $('#attachment-preview-close').focus();
}
/** 解析会话历史里的用户消息 content（字符串或数组）→ { text, attachments }（历史恢复最小渲染） */
function parseUserContent(content) {
  if (typeof content === 'string') return { text: content, attachments: [] };
  if (!Array.isArray(content)) return { text: '', attachments: [] };
  const attachments = [];
  let text = '';
  content.forEach((p) => {
    if (!p || typeof p !== 'object') return;
    if (p.type === 'image_url') {
      const url = (p.image_url && typeof p.image_url.url === 'string') ? p.image_url.url : '';
      attachments.push({ id: attachId(), kind: 'image', name: t('attach.image'), dataUrl: url.startsWith('data:image/') ? url : '' });
    } else if (p.type === 'text' && typeof p.text === 'string') {
      const m = p.text.match(/^【附件：(.+?)】\n([\s\S]*)$/);
      if (m) {
        attachments.push({ id: attachId(), kind: 'text', name: m[1], content: m[2], size: m[2].length });
      } else if (p.text.startsWith('[附件：')) {
        const nm = p.text.replace(/^\[附件：(.+?)（[\s\S]*$/, '$1');
        attachments.push({ id: attachId(), kind: 'path', name: nm || '附件' });
      } else {
        text += p.text;
      }
    }
  });
  return { text, attachments };
}

/* ---------------- DeepSeek chat-demo ReplyArea 对等：回复时间线容器 ----------------
 * 将同一轮的思考与搜索/浏览步骤收进可折叠的 .reply-area：标题由 OmniTimeline.areaTitle
 * 推导（正在思考 / 已思考（用时 N 秒）/ 正在搜索 / 正在浏览网页 / 已停止），
 * 点击标题折叠全部步骤；历史与实时流共用。直接调用 thinkingBlock() 仍保持独立块兼容。 */
let currentReplyArea = null;
const TIMELINE_TOOL_NAMES = new Set(['web_search', 'deep_search', 'image_search', 'deep_image_search', 'web_fetch', 'web_open', 'web_find', 'web_read_link', 'read_file', 'search_code', 'list_directory']);
function replyTimelineArea(sessionId, opts = {}) {
  setEmptyState(false);
  const wrap = el('div', 'reply-area');
  const head = el('div', 'reply-area-head');
  const icon = el('span', 'reply-area-icon');
  icon.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><use href="#i-think"/></svg>';
  const title = el('span', 'reply-area-title');
  const chevron = el('span', 'reply-area-chevron', '▾');
  head.append(icon, title, chevron);
  const stepsEl = el('div', 'reply-area-steps');
  wrap.append(head, stepsEl);
  const area = {
    el: wrap,
    head,
    titleEl: title,
    stepsEl,
    entries: [],
    sessionId,
    streaming: !!opts.streaming,
    hasResponse: !!opts.hasResponse,
    stopped: !!opts.stopped,
    hideTitle: false,
    _open: true,
    sources: [],
  };
  area.registerSources = (list) => {
    if (!Array.isArray(list)) return;
    for (const s of list) {
      if (!s || !/^https?:\/\//i.test(String(s.url || ''))) continue;
      if (area.sources.some((x) => x.url === s.url)) continue;
      area.sources.push({
        title: s.title || sourceHostname(s.url),
        url: s.url,
        ...(s.snippet ? { snippet: s.snippet } : {}),
      });
    }
  };
  stepsEl._area = area;
  wrap._area = area;
  head.addEventListener('click', () => {
    area._open = !area._open;
    stepsEl.classList.toggle('hidden', !area._open);
    chevron.textContent = area._open ? '▾' : '▸';
  });
  area.updateTitle = () => {
    const hasThinking = area.entries.some((e) => e.type === 'thinking');
    head.classList.toggle('hidden', area.hideTitle || !hasThinking);
    const lib = window.OmniTimeline;
    let text;
    if (area.hasResponse) {
      const sec = lib ? lib.getTotalThinkingSeconds(area.entries, Date.now()) : null;
      if (sec === null || sec === undefined) text = t('timeline.thinkingSwitch');
      else text = sec === 1 ? t('timeline.doneOne') : t('timeline.done', { n: sec });
    } else if (area.stopped) {
      text = t('timeline.stopped');
    } else if (lib) {
      const desc = lib.areaTitle({ steps: area.entries, answer: null }, area.streaming, Date.now(), false);
      text = t(desc.key, desc.params || {});
    } else {
      text = t(area.streaming ? 'timeline.thinking' : 'timeline.stopped');
    }
    title.textContent = text;
    wrap.classList.toggle('running', area.streaming && !area.hasResponse && !area.stopped);
    wrap.classList.toggle('stopped', area.stopped);
    wrap.dataset.status = area.hasResponse ? 'done' : area.stopped ? 'stopped' : area.streaming ? 'wip' : 'done';
  };
  area.register = (entry) => { area.entries.push(entry); area.updateTitle(); return entry; };
  area.updateTitle();
  (opts.parent || msgList()).appendChild(wrap);
  return area;
}
function ensureLiveReplyArea(sessionId) {
  if (currentReplyArea && currentReplyArea.sessionId === sessionId && currentReplyArea.el.isConnected) {
    currentReplyArea.streaming = true;
    currentReplyArea.updateTitle();
    return currentReplyArea;
  }
  currentReplyArea = replyTimelineArea(sessionId, { streaming: true });
  return currentReplyArea;
}
/** 结束当前实时时间线（不传 finishState 时仅解绑，后续步骤另起新时间线） */
function closeLiveReplyArea(finishState) {
  const area = currentReplyArea;
  currentReplyArea = null;
  if (!area) return null;
  if (finishState) {
    if (finishState.hasResponse !== undefined) area.hasResponse = !!finishState.hasResponse;
    if (finishState.stopped !== undefined) area.stopped = !!finishState.stopped;
    area.streaming = finishState.streaming === true;
    area.updateTitle();
  }
  return area;
}
function startLiveThinking(sessionId) {
  const area = ensureLiveReplyArea(sessionId);
  const b = thinkingBlock(sessionId, area.stepsEl);
  const entry = area.register({ type: 'thinking', startedAt: Date.now() });
  b._area = area;
  b._timelineEntry = entry;
  b._onFinish = (stopped) => {
    if (entry.endedAt === undefined) entry.endedAt = Date.now();
    if (stopped) { area.stopped = true; area.streaming = false; }
    area.updateTitle();
  };
  return b;
}

/* 思考块 */
function thinkingBlock(sessionId, parent) {
  setEmptyState(false);
  const b = makeBlock('thinking', sessionId);
  const wrap = el('div', 'msg');
  const box = el('div', 'thinking running');
  // 默认展开；head 用 `- thinking · 耗时` 风格（running 时 spinner 替代 `-`，耗时实时走）
  const head = el('div', 'th-head');
  const icon = el('span', 'th-icon');
  const label = el('span', 'th-label');
  head.appendChild(icon); head.appendChild(label);
  const body = el('div', 'th-body');
  if (state.thinkingCollapsed) {
    body.classList.add('hidden');
    head.classList.add('collapsed');
  }
  head.addEventListener('click', () => {
    const collapsed = body.classList.toggle('hidden');
    head.classList.toggle('collapsed', collapsed);
    updateThinkingHead(b, head, box);
  });
  box.appendChild(head); box.appendChild(body);
  wrap.appendChild(box);
  (parent || msgList()).appendChild(wrap);
  b._chars = 0;
  b._body = body;
  b._head = head;
  b._box = box;
  b._claimed = false; // SSE 是否已认领（doSend 预建空块 false；收到 start/chunk 后 true）
  b._startTime = Date.now();
  b._durMs = 0;
  box.dataset.startTime = String(b._startTime);
  updateThinkingHead(b, head, box);
  b.finish = (opts) => {
    const stopped = opts === true || (opts && opts.stopped === true);
    if (stopped) {
      b._stopped = true;
      box.dataset.stopped = '1';
    }
    box.classList.remove('running');
    b._durMs = Date.now() - b._startTime;
    box.dataset.durMs = String(b._durMs);
    if (!b._chars) { wrap.remove(); } // 本轮无实际思考：移除预建空模块
    else {
      updateThinkingHead(b, head, box);
      if (!body.classList.contains('hidden')) scrollBottom();
    }
    if (typeof b._onFinish === 'function') b._onFinish(stopped);
  };
  return b;
}

/* thinking head 文本（DeepSeek chat-demo ReplyArea 对等）：
 * running = 「正在思考」/「Thinking」；完成 = 「已思考（用时 N 秒）」/「Thought for N seconds」；
 * 折叠/展开只切换图标（+/-）与内容显示，标题保留用时；点击标题切换。 */
function formatDuration(ms) {
  const s = ms / 1000;
  if (s < 60) return s.toFixed(1) + 's';
  const m = Math.floor(s / 60);
  const rs = Math.round(s % 60);
  return m + 'm' + rs + 's';
}
function updateThinkingHead(b, head, box) {
  const icon = head.querySelector('.th-icon');
  const label = head.querySelector('.th-label');
  if (!label) return;
  const collapsed = head.classList.contains('collapsed');
  const running = box.classList.contains('running');
  // running 时实时耗时；完成用终值
  const dur = b._durMs || (running ? Date.now() - (b._startTime || Date.now()) : 0);
  const sec = Math.max(1, Math.round(dur / 1000));
  const labelText = running
    ? t('thinking.deep.running')
    : b._stopped
      ? t('thinking.deep.stopped')
      : (sec === 1 ? t('thinking.deep.doneOne') : t('thinking.deep.done', { n: sec }));
  if (collapsed) {
    if (icon) {
      icon.textContent = '+';
      icon.classList.remove('spinning');
    }
  } else if (running) {
    if (icon) {
      icon.innerHTML = `<span class="spin spinning">${SPIN[spinIdx % SPIN.length]}</span>`;
    }
  } else if (icon) {
    icon.textContent = '-';
    icon.classList.remove('spinning');
  }
  label.innerHTML = '';
  const title = document.createElement('span');
  title.className = 'th-title';
  title.textContent = labelText;
  label.appendChild(title);
}

/* ---------------- DeepSeek chat-demo 对等：搜索来源解析 / 摘要块 / 右侧来源面板 ---------------- */
function sourceHostname(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return String(url || ''); }
}
/** 客户端从工具输出解析来源（与 src/output/web-sources.ts 同口径；历史消息回放用） */
function parseWebSourcesClient(output, name) {
  const text = String(output || '');
  if (!text.trim()) return [];
  if (name === 'web_fetch') {
    const m = /^###\s+(https?:\/\/\S+)/m.exec(text);
    if (!m) return [];
    const url = m[1];
    const body = text.slice(m.index + m[0].length).replace(/^\s+/, '');
    const firstLine = body.split('\n').map((l) => l.trim()).find(Boolean) || '';
    return [{ title: sourceHostname(url), url, ...(firstLine ? { snippet: firstLine.slice(0, 180) } : {}) }];
  }
  const sources = [];
  let current = null;
  const flush = () => {
    if (!current || !current.url) { current = null; return; }
    const snippet = current.snippet.join(' ').trim();
    sources.push({ title: current.title || sourceHostname(current.url), url: current.url, ...(snippet ? { snippet: snippet.slice(0, 240) } : {}) });
    current = null;
  };
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const numbered = /^(\d+)\.\s+(.+)$/.exec(line);
    if (numbered) {
      if (current) flush();
      if (sources.length >= 8) break;
      current = { title: numbered[2].trim(), snippet: [] };
      continue;
    }
    if (!current) continue;
    if (!current.url && /^https?:\/\/\S+$/.test(line)) { current.url = line; continue; }
    if (current.url && current.snippet.length < 2 && line && !line.startsWith('…')) {
      current.snippet.push(line.replace(/\s*·\s*GitHub:\s*\S+$/i, ''));
    }
  }
  if (current) flush();
  return sources.filter((s) => /^https?:\/\//i.test(s.url)).slice(0, 8);
}
/** DeepSeek ReplyArea SearchRow 变体：普通搜索 / deep_search / image_search / deep_image_search */
function searchKindFor(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'deep_image_search') return 'deep_image_search';
  if (name === 'image_search') return 'image_search';
  if (name === 'deep_search') return 'deep_search';
  if (typeof a.kind === 'string' && ['search', 'deep_search', 'image_search', 'deep_image_search'].includes(a.kind)) return a.kind;
  if (a.deep === true) return 'deep_search';
  return 'search';
}
function renderSearchBlock(block, name, sources, opts) {
  block.innerHTML = '';
  const status = (opts && opts.status) || 'done';
  block.classList.toggle('running', status === 'wip');
  const n = Array.isArray(sources) ? sources.length : 0;
  const isFetch = name === 'web_fetch';
  const kind = (opts && opts.kind) || 'search';
  const isDeep = kind === 'deep_search' || kind === 'deep_image_search';
  const isImage = kind === 'image_search' || kind === 'deep_image_search';
  const query = opts && opts.query ? String(opts.query) : '';
  const openUrl = opts && opts.url ? String(opts.url) : '';
  let summary;
  if (status === 'wip') {
    if (isFetch) summary = t('timeline.openingUrl', { url: openUrl || '…' });
    else if (isImage) summary = t('timeline.imageSearching');
    else if (query) summary = t('timeline.searchingQuery', { q: query });
    else if (isDeep) summary = t('timeline.deepSearching');
    else summary = t('timeline.searching');
  } else if (status === 'failed') {
    summary = isFetch ? t('search.failedFetch') : (isDeep ? t('search.deepFailed') : t('search.failed'));
  } else if (status === 'stopped') {
    summary = t('timeline.stopped');
  } else if (status === 'empty') {
    summary = isDeep ? t('search.deepNoResults') : t('search.noResults');
  } else if (isFetch) {
    summary = t('search.fetchedPage');
  } else if (isDeep) {
    summary = n === 1 ? t('search.deepOne') : t('search.deepPages', { n });
  } else {
    summary = n === 1 ? t('search.readPage') : t('search.readPages', { n });
  }
  block.classList.add('search-block');
  block.dataset.kind = kind;
  block.classList.toggle('failed', status === 'failed');
  block.classList.toggle('wip', status === 'wip');
  block.classList.toggle('stopped', status === 'stopped');
  block.dataset.status = status;
  if (status === 'wip') block.setAttribute('aria-busy', 'true');
  else block.removeAttribute('aria-busy');
  const head = el('div', 'explored-head search-summary');
  const icon = status === 'failed' ? '⚠' : status === 'wip' ? SPIN[spinIdx % SPIN.length] : '↗';
  head.appendChild(el('span', 'explored-icon' + (status === 'wip' ? ' spin' : ''), icon));
  head.appendChild(el('span', 'explored-title', summary));
  if (status === 'done' && n > 0) {
    const chips = el('span', 'search-summary-chips');
    sources.slice(0, 3).forEach((s) => chips.appendChild(el('span', 'search-chip', sourceHostname(s.url))));
    if (n > 3) chips.appendChild(el('span', 'search-chip', `+${n - 3}`));
    head.appendChild(chips);
    head.addEventListener('click', (e) => { e.stopPropagation(); openSearchPanel(sources); });
  }
  block.appendChild(head);
  const detail = (opts && opts.detail) || '';
  if (status === 'failed' && detail) {
    block.appendChild(el('div', 'explored-item error', detail.slice(0, 240)));
  }
}
/** DeepSeek ReplyArea OpenRow：浏览 N 个页面 + 最多 5 个页面链接 + 查看全部（点击标题打开右侧来源面板） */
function renderOpenBlock(block, pages, opts = {}) {
  block.innerHTML = '';
  const status = opts.status || 'done';
  const list = (Array.isArray(pages) ? pages : []).filter((p) => p && p.url);
  block.className = `explored-block timeline-row open-row ${status}`;
  block.dataset.status = status;
  if (status === 'wip') block.setAttribute('aria-busy', 'true');
  else block.removeAttribute('aria-busy');
  const head = el('div', 'explored-head search-summary tl-open-head');
  const icon = status === 'failed' ? '⚠' : status === 'wip' ? SPIN[spinIdx % SPIN.length] : '↗';
  head.appendChild(el('span', 'explored-icon' + (status === 'wip' ? ' spin' : ''), icon));
  const intro = status === 'failed'
    ? t('timeline.openFailed')
    : status === 'wip'
      ? t('timeline.browsing')
      : (list.length <= 1 ? t('timeline.onePage') : t('timeline.pages', { n: list.length }));
  head.appendChild(el('span', 'explored-title', intro));
  if (list.length) {
    head.addEventListener('click', (e) => {
      e.stopPropagation();
      openSearchPanel(list.map((p) => ({ url: p.url, title: p.title || sourceHostname(p.url), snippet: p.snippet || '' })));
    });
  }
  block.appendChild(head);
  if (status !== 'failed' && list.length) {
    const row = el('div', 'tl-pages');
    list.slice(0, 5).forEach((page) => {
      const a = document.createElement('a');
      a.className = 'tl-page' + (page.status === 'failed' ? ' failed' : '');
      a.href = page.url;
      a.target = '_blank';
      a.rel = 'noreferrer';
      a.dataset.url = page.url;
      a.appendChild(el('span', 'tl-page-text', page.title || sourceHostname(page.url)));
      a.appendChild(el('span', 'tl-page-icon', '↗'));
      row.appendChild(a);
    });
    if (list.length > 5) {
      const more = el('button', 'tl-chip tl-view-all', t('timeline.viewAllPages', { n: list.length }));
      more.type = 'button';
      more.addEventListener('click', () => openSearchPanel(list.map((p) => ({ url: p.url, title: p.title || sourceHostname(p.url) }))));
      row.appendChild(more);
    }
    block.appendChild(row);
  } else if (status === 'failed' && opts.detail) {
    block.appendChild(el('div', 'explored-item error', String(opts.detail).slice(0, 240)));
  }
}

/** DeepSeek ReplyArea FindRow：查找关键词 + 状态 chip（wip 空 / done ✓ / failed ✕） */
function renderFindBlock(block, patterns, opts = {}) {
  block.innerHTML = '';
  const status = opts.status || 'done';
  const list = Array.isArray(patterns) ? patterns : [];
  const allFailed = list.length > 0 && list.every((p) => p.status === 'failed');
  const wip = status === 'wip' || list.some((p) => p.status === 'wip');
  block.className = `explored-block timeline-row find-row ${allFailed || status === 'failed' ? 'failed' : wip ? 'wip' : 'done'}`;
  block.dataset.status = status;
  const head = el('div', 'explored-head tl-find-head');
  const icon = allFailed || status === 'failed' ? '⚠' : wip ? SPIN[spinIdx % SPIN.length] : '↗';
  head.appendChild(el('span', 'explored-icon' + (wip ? ' spin' : ''), icon));
  head.appendChild(el('span', 'explored-title', status === 'failed' || allFailed ? t('timeline.findFailed') : wip ? t('timeline.finding') : t('timeline.findIntro')));
  block.appendChild(head);
  const chips = el('div', 'tl-chips');
  list.forEach((item) => {
    const st = item.status || status;
    const chip = el('span', 'tl-chip' + (st === 'failed' ? ' failed' : st === 'done' ? ' done' : ' wip'));
    chip.dataset.pattern = String(item.pattern || '');
    chip.dataset.status = st;
    if (st === 'done') chip.appendChild(el('span', 'tl-chip-icon', '✓'));
    else if (st === 'failed') chip.appendChild(el('span', 'tl-chip-icon', '✕'));
    chip.appendChild(el('span', 'tl-chip-text', String(item.pattern || '')));
    chips.appendChild(chip);
  });
  block.appendChild(chips);
  if (opts.detail && (status === 'failed' || allFailed)) {
    block.appendChild(el('div', 'explored-item error', String(opts.detail).slice(0, 240)));
  }
}

/** DeepSeek ReplyArea ReadLinkRow：正在阅读链接（仅进行态显示，带页面链接） */
function renderReadLinkBlock(block, links, opts = {}) {
  block.innerHTML = '';
  const status = opts.status || 'wip';
  const list = (Array.isArray(links) ? links : []).filter((l) => l && l.url);
  block.className = `explored-block timeline-row read-link-row ${status}`;
  block.dataset.status = status;
  const head = el('div', 'explored-head tl-read-link-head');
  const icon = status === 'failed' ? '⚠' : status === 'wip' ? SPIN[spinIdx % SPIN.length] : '↗';
  head.appendChild(el('span', 'explored-icon' + (status === 'wip' ? ' spin' : ''), icon));
  head.appendChild(el('span', 'explored-title' + (status === 'wip' ? ' shimmer' : ''), status === 'failed' ? t('timeline.readLinkFailed') : t('timeline.readingLink')));
  block.appendChild(head);
  if (list.length) {
    const row = el('div', 'tl-pages');
    list.forEach((link) => {
      const a = document.createElement('a');
      a.className = 'tl-page' + (link.status === 'failed' ? ' failed' : '');
      a.href = link.url;
      a.target = '_blank';
      a.rel = 'noreferrer';
      a.dataset.url = link.url;
      a.appendChild(el('span', 'tl-page-text', link.title || sourceHostname(link.url)));
      a.appendChild(el('span', 'tl-page-icon', '↗'));
      row.appendChild(a);
    });
    block.appendChild(row);
  }
  if (status === 'failed' && opts.detail) {
    block.appendChild(el('div', 'explored-item error', String(opts.detail).slice(0, 240)));
  }
}
function openSearchPanel(sources) {
  const panel = $('#search-panel');
  const body = $('#search-panel-body');
  const scrim = $('#search-panel-scrim');
  if (!panel || !body) return;
  body.innerHTML = '';
  const list = Array.isArray(sources) ? sources.filter((s) => s && /^https?:\/\//i.test(String(s.url || ''))) : [];
  if (!list.length) body.appendChild(el('div', 'dir-empty', t('search.noSources')));
  list.forEach((s, i) => {
    const a = document.createElement('a');
    a.className = 'source-card';
    a.href = s.url;
    a.target = '_blank';
    a.rel = 'noreferrer';
    a.dataset.index = String(i + 1);
    const siteRow = el('div', 'source-site-row');
    siteRow.appendChild(el('span', 'source-index', String(i + 1)));
    siteRow.appendChild(el('span', 'source-site', sourceHostname(s.url)));
    a.appendChild(siteRow);
    a.appendChild(el('div', 'source-title', s.title || s.url));
    if (s.snippet) a.appendChild(el('div', 'source-snippet', s.snippet));
    body.appendChild(a);
  });
  panel.classList.remove('hidden');
  scrim?.classList.remove('hidden');
}
function closeSearchPanel() {
  $('#search-panel')?.classList.add('hidden');
  $('#search-panel-scrim')?.classList.add('hidden');
}
$('#btn-close-search-panel')?.addEventListener('click', closeSearchPanel);
$('#search-panel-scrim')?.addEventListener('click', closeSearchPanel);
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const panel = $('#search-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  e.preventDefault();
  e.stopPropagation();
  closeSearchPanel();
}, true);

/* 工具卡片 */
const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let spinIdx = 0;
function toolBlock(sessionId, data, parent) {
  setEmptyState(false);
  const b = makeBlock('tool', sessionId);
  const wrap = el('div', 'msg');
  const name = data.name || 'tool';
  const SEARCH_TOOL_NAMES = ['web_search', 'deep_search', 'image_search', 'deep_image_search'];
  const SERVER_STEP_NAMES = ['web_open', 'web_find', 'web_read_link'];
  const isExplored = name === 'read_file' || name === 'search_code' || name === 'list_directory' || name === 'web_fetch' || SEARCH_TOOL_NAMES.includes(name) || SERVER_STEP_NAMES.includes(name);
  const isEdit = name === 'write_file' || name === 'edit_file';
  const isWebSearch = name === 'web_fetch' || SEARCH_TOOL_NAMES.includes(name);

  if (isExplored) {
    const area = parent && parent._area ? parent._area : null;
    // DeepSeek server_tool_use 桥接步骤（loop/历史将服务端块映射为这三个工具名）：
    // open_page=OpenRow、find_in_page=FindRow、read_link=ReadLinkRow（仅进行态展示，完成后隐藏）。
    if (name === 'web_open') {
      const u = String(data.args?.url || data.argsPreview || '');
      const block = el('div', 'explored-block');
      const entry = area ? area.register({ type: 'open', pages: [{ url: u, title: u, status: 'wip' }], status: 'wip' }) : null;
      renderOpenBlock(block, [{ url: u, title: u, status: 'wip' }], { status: 'wip' });
      wrap.appendChild(block);
      (parent || msgList()).appendChild(wrap);
      b._card = block;
      b._area = area;
      b._entry = entry;
      b.appendLive = () => {};
      b.spin = (frame) => {
        const elIcon = block.querySelector('.explored-icon');
        if (elIcon) elIcon.textContent = frame;
      };
      b.result = (r) => {
        const sources = Array.isArray(r.detail?.sources) ? r.detail.sources : [];
        const st = r.ok ? 'done' : 'failed';
        // 对齐 DeepSeek SourceRegistry prepass：普通 open_page/find_in_page/read_link 不登记引用来源编号；
        // 仅配对 server_tool_use.kind=deep_search 的抓取结果登记（与 anthropic.ts 流式编号一致）
        const isDeepFetch = String(data.args?.kind || '') === 'deep_search';
        if (st === 'done' && area && isDeepFetch) {
          area.registerSources?.(sources.length ? sources : (u ? [{ url: u, title: u }] : []));
        }
        const pages = sources.length
          ? sources.map((s) => ({ url: s.url, title: s.title || sourceHostname(s.url), snippet: s.snippet || '', status: st }))
          : (u ? [{ url: u, title: u, status: st }] : []);
        if (entry) { entry.status = st; entry.pages = pages; }
        renderOpenBlock(block, pages, { status: st, detail: r.ok ? '' : (r.error || (r.preview || [])[0] || '') });
        if (area) area.updateTitle();
        scrollBottom();
      };
      return b;
    }
    if (name === 'web_find') {
      const pattern = String(data.args?.pattern || data.argsPreview || '');
      const block = el('div', 'explored-block');
      const entry = area ? area.register({ type: 'find', patterns: [{ pattern, status: 'wip' }] }) : null;
      renderFindBlock(block, [{ pattern, status: 'wip' }], { status: 'wip' });
      wrap.appendChild(block);
      (parent || msgList()).appendChild(wrap);
      b._card = block;
      b._area = area;
      b._entry = entry;
      b.appendLive = () => {};
      b.spin = (frame) => {
        const elIcon = block.querySelector('.explored-icon');
        if (elIcon) elIcon.textContent = frame;
      };
      b.result = (r) => {
        const st = r.ok ? 'done' : 'failed';
        if (entry) entry.patterns = [{ pattern, status: st }];
        renderFindBlock(block, [{ pattern, status: st }], { status: st, detail: r.ok ? '' : (r.error || (r.preview || [])[0] || '') });
        if (area) area.updateTitle();
        scrollBottom();
      };
      return b;
    }
    if (name === 'web_read_link') {
      const u = String(data.args?.url || data.argsPreview || '');
      const block = el('div', 'explored-block');
      const entry = area ? area.register({ type: 'read_link', links: [{ url: u, title: u, status: 'wip' }] }) : null;
      renderReadLinkBlock(block, [{ url: u, title: u, status: 'wip' }], { status: 'wip' });
      wrap.appendChild(block);
      (parent || msgList()).appendChild(wrap);
      b._card = block;
      b._area = area;
      b._entry = entry;
      b.appendLive = () => {};
      b.spin = (frame) => {
        const elIcon = block.querySelector('.explored-icon');
        if (elIcon) elIcon.textContent = frame;
      };
      b.result = () => {
        // 阅读链接成功后隐藏（失败也不在时间线保留，对齐 DeepSeek view.ts 仅展示进行态）
        if (entry) {
          const st = 'done';
          entry.links = [{ url: u, title: u, status: st }];
          if (area) {
            const idx = area.entries.indexOf(entry);
            if (idx >= 0) area.entries.splice(idx, 1);
          }
        }
        wrap.classList.add('hidden');
        if (area) area.updateTitle();
        scrollBottom();
      };
      return b;
    }
    if (name === 'web_fetch') {
      const u = String(data.args?.url || data.argsPreview || '');
      const block = el('div', 'explored-block');
      const entry = area ? area.register({ type: 'open', pages: [{ url: u, title: u, status: 'wip' }], status: 'wip' }) : null;
      renderReadLinkBlock(block, [{ url: u, title: u, status: 'wip' }], { status: 'wip' });
      wrap.appendChild(block);
      (parent || msgList()).appendChild(wrap);
      b._card = block;
      b._area = area;
      b._entry = entry;
      b.appendLive = () => {};
      b.spin = (frame) => {
        const elIcon = block.querySelector('.explored-icon');
        if (elIcon) elIcon.textContent = frame;
      };
      b.result = (r) => {
        const sources = Array.isArray(r.detail?.sources) ? r.detail.sources : parseWebSourcesClient((r.preview || []).join('\n'), name);
        if (!r.ok) {
          if (entry) { entry.status = 'failed'; entry.pages = [{ url: u, title: u, status: 'failed' }]; }
          renderOpenBlock(block, [{ url: u, title: u, status: 'failed' }], { status: 'failed', detail: r.error || (r.preview || [])[0] || '' });
        } else {
          // 单一引用注册表：客户端 web_fetch 不登记 Anthropic citation 编号（仅服务端 prepass/citation 来源）
          const pages = sources.length
            ? sources.map((s) => ({ url: s.url, title: s.title || sourceHostname(s.url), snippet: s.snippet || '', status: 'done' }))
            : (u ? [{ url: u, title: u, status: 'done' }] : []);
          if (entry) { entry.status = 'done'; entry.pages = pages; }
          renderOpenBlock(block, pages, { status: 'done' });
        }
        if (area) area.updateTitle();
        scrollBottom();
      };
      return b;
    }
    if (name === 'search_code') {
      const q = String(data.args?.query || data.args?.q || data.args?.pattern || data.argsPreview || '');
      const block = el('div', 'explored-block');
      const entry = area ? area.register({ type: 'find', patterns: [{ pattern: q, status: 'wip' }] }) : null;
      renderFindBlock(block, [{ pattern: q, status: 'wip' }], { status: 'wip' });
      wrap.appendChild(block);
      (parent || msgList()).appendChild(wrap);
      b._card = block;
      b._area = area;
      b._entry = entry;
      b.appendLive = () => {};
      b.spin = (frame) => {
        const elIcon = block.querySelector('.explored-icon');
        if (elIcon) elIcon.textContent = frame;
      };
      b.result = (r) => {
        let matches = 0;
        if (r.preview && r.preview.length) {
          const first = r.preview[0] ?? '';
          const m = first.match(/(\d+)\s*处/);
          if (m) matches = parseInt(m[1], 10);
          else matches = r.preview.filter((l) => l.trim() && !l.startsWith('…') && !l.includes('匹配结果')).length;
        }
        const label = matches > 0 ? `${q} (${matches})` : q;
        const st = r.ok ? 'done' : 'failed';
        if (entry) { entry.patterns = [{ pattern: label, status: st }]; }
        renderFindBlock(block, [{ pattern: label, status: st }], { status: st, detail: r.error || '' });
        if (area) area.updateTitle();
        scrollBottom();
      };
      return b;
    }
    if (isWebSearch) {
      const isFetchTool = name === 'web_fetch';
      const q = isFetchTool ? '' : String(data.args?.query || data.args?.q || (Array.isArray(data.args?.queries) ? data.args.queries.join(' ') : '') || data.argsPreview || '');
      const u = isFetchTool ? String(data.args?.url || (Array.isArray(data.args?.urls) ? data.args.urls[0] : '') || data.argsPreview || '') : '';
      const kind = isFetchTool ? 'search' : searchKindFor(name, data.args);
      const block = el('div', 'explored-block');
      const entry = area ? area.register({
        type: 'search', id: data.seq != null ? 'search-' + data.seq : b.id, kind,
        action: 'search', queries: q ? [q] : [], results: [], status: 'wip',
      }) : null;
      renderSearchBlock(block, name, [], { status: 'wip', query: q, url: u, kind });
      wrap.appendChild(block);
      (parent || msgList()).appendChild(wrap);
      b._card = block;
      b._area = area;
      b._entry = entry;
      b.appendLive = () => {};
      b.spin = (frame) => {
        const elIcon = block.querySelector('.explored-icon');
        if (elIcon) elIcon.textContent = frame;
      };
      b.result = (r) => {
        const sources = Array.isArray(r.detail?.sources) ? r.detail.sources : parseWebSourcesClient((r.preview || []).join('\n'), 'web_search');
        if (!r.ok) {
          if (entry) entry.status = 'failed';
          renderSearchBlock(block, name, [], { status: 'failed', detail: r.error || (r.preview || [])[0] || '', query: q, url: u, kind });
        } else if (sources.length) {
          if (entry) { entry.status = 'done'; entry.results = sources; }
          // 单一引用注册表：客户端 web_search 不登记 Anthropic citation 编号（仅服务端 prepass/citation 来源）
          renderSearchBlock(block, name, sources, { status: 'done', query: q, url: u, kind });
        } else {
          if (entry) entry.status = 'done';
          renderSearchBlock(block, name, [], { status: 'empty', query: q, url: u, kind });
        }
        if (area) area.updateTitle();
        scrollBottom();
      };
      return b;
    }
    const block = el('div', 'explored-block running');
    const headText = name === 'read_file' ? 'Explored — 1 read' : name === 'web_fetch' ? 'Explored — 1 fetch' : 'Explored — 1 search';
    const head = el('div', 'explored-head');
    head.innerHTML = `<span class="explored-icon">→</span><span class="explored-title">${esc(headText)}</span> <span class="spin">${SPIN[0]}</span>`;
    const item = el('div', 'explored-item', data.argsPreview || name);
    item.classList.add('hidden');
    head.addEventListener('click', () => {
      item.classList.toggle('hidden');
    });
    block.appendChild(head);
    block.appendChild(item);
    wrap.appendChild(block);
    msgList().appendChild(wrap);

    b._card = block;
    b.appendLive = () => {};
    b.spin = (frame) => {
      const sp = head.querySelector('.spin');
      if (sp) sp.textContent = frame;
    };
    b.result = (r) => {
      block.classList.remove('running');
      const sp = head.querySelector('.spin');
      if (sp) sp.remove();
      if (name === 'search_code') {
        let matches = 0;
        if (r.preview && r.preview.length) {
          const first = r.preview[0] ?? '';
          const m = first.match(/(\d+)\s*处/);
          if (m) matches = parseInt(m[1], 10);
          else matches = r.preview.filter((l) => l.trim() && !l.startsWith('…') && !l.includes('匹配结果')).length;
        }
        item.textContent = `${data.argsPreview || name} (${matches} match${matches > 1 ? 'es' : ''})`;
      } else if (name === 'list_directory') {
        let count = 0;
        if (r.preview && r.preview.length) {
          const first = r.preview[0] ?? '';
          const m = first.match(/(\d+)\s*个/);
          if (m) count = parseInt(m[1], 10);
          else count = r.preview.filter((l) => l.trim() && !l.startsWith('…')).length;
        }
        item.textContent = `${data.argsPreview || name}${count > 0 ? ` (${count} items)` : ''}`;
      } else if (name === 'read_file' || name === 'web_fetch') {
        item.textContent = data.argsPreview || name;
      }
      if (!r.ok) {
        item.classList.add('error');
        if (r.error) item.textContent += ` [${r.error}]`;
      }
      scrollBottom();
    };
    return b;
  }

  if (isEdit) {
    const diffWrap = el('div', 'tc-diff running');
    const initTitle = name === 'write_file' ? `← Write ${data.args?.path || ''}` : `← Edit ${data.args?.path || ''}`;
    diffWrap.innerHTML = `<div class="md-diff-wrap"><div class="md-diff-head-title">${esc(initTitle)} <span class="spin">${SPIN[0]}</span></div></div>`;
    wrap.appendChild(diffWrap);
    msgList().appendChild(wrap);

    b._card = diffWrap;
    b.appendLive = () => {};
    b.spin = (frame) => {
      const sp = diffWrap.querySelector('.spin');
      if (sp) sp.textContent = frame;
    };
    b.result = (r) => {
      diffWrap.classList.remove('running');
      const diff = r.detail?.diff;
      const edit = r.detail?.edit;
      if (r.ok && name === 'edit_file' && edit && window.OmniMarkdown?.renderEditDiff) {
        diffWrap.innerHTML = window.OmniMarkdown.renderEditDiff(edit.path, edit.oldLines, edit.newLines);
      } else if (r.ok && name === 'write_file' && diff && window.OmniMarkdown?.renderFileDiff) {
        diffWrap.innerHTML = window.OmniMarkdown.renderFileDiff(diff.original, diff.content, diff.path);
      } else {
        const title = name === 'write_file' ? `← Write ${data.args?.path || ''}` : `← Edit ${data.args?.path || ''}`;
        const noOut = r.ok ? t('tool.noOutput') : (r.error || t('tool.failed'));
        diffWrap.innerHTML = `<div class="md-diff-wrap"><div class="md-diff-head-title">${esc(title)}</div><pre class="tc-output">${esc((r.preview || []).join('\n') || noOut)}</pre></div>`;
      }
      scrollBottom();
    };
    return b;
  }

  const card = el('div', 'tool-card running');
  const head = el('div', 'tc-head');
  let st = null;
  if (name === 'run_command') {
    const cmd = (data.args?.command || data.argsPreview || '').trim().replace(/^●\s*Bash\(/, '').replace(/\)$/, '').replace(/^\$\s*/, '');
    head.innerHTML = `<span class="tool-prompt">$</span> <span class="tool-cmd">${esc(cmd)}</span> <span class="spin">${SPIN[0]}</span>`;
  } else if (name === 'delegate') {
    // 子代理卡片（1.0 可视化）：标题 = 委托摘要，状态 = 运行中 spinner；
    // body 折叠容器 = 执行明细（subagent 事件驱动追加：思考/工具/结果）
    const summary = data.argsPreview || 'delegate';
    head.innerHTML = `<span class="tc-cmd">${esc(t('subagent.label'))}</span> <span class="tc-delegate-task">${esc(summary)}</span> <span class="spin">${SPIN[0]}</span>`;
    st = el('span', 'tc-state');
    st.textContent = t('subagent.running');
    head.appendChild(st);
  } else {
    head.appendChild(el('span', 'tc-cmd', data.name || 'tool'));
    st = el('span', 'tc-state');
    st.innerHTML = `<span class="spin">${SPIN[0]}</span>${esc(data.argsPreview || t('tool.running'))}`;
    head.appendChild(st);
  }
  const body = el('div', 'tc-body');
  body.classList.add('hidden');
  const live = el('div', 'tc-live');
  live.classList.add('hidden');
  head.addEventListener('click', () => {
    if (!card.classList.contains('running') || name === 'delegate') body.classList.toggle('hidden');
  });
  card.appendChild(head); card.appendChild(live); card.appendChild(body);
  wrap.appendChild(card);
  msgList().appendChild(wrap);
  b._card = card; b._head = head; b._st = st; b._body = body; b._live = live; b._data = data;
  b._input = data.args && Object.keys(data.args).length ? JSON.stringify(data.args, null, 2) : data.argsPreview || '';
  b._output = t('tool.runningEllipsis');
  b._error = false;
  b._liveBuf = [];
  b.spin = (frame) => {
    const sp = head.querySelector('.spin');
    if (sp) sp.textContent = frame;
  };
  b.appendLive = (line) => {
    if (!line) return;
    b._liveBuf.push(line);
    if (b._liveBuf.length > 16) b._liveBuf.shift();
    const show = b._liveBuf.slice(-6);
    const hidden = b._liveBuf.length - show.length;
    b._live.innerHTML = '';
    for (const ln of show) {
      const row = el('div', 'tc-live-line');
      row.textContent = ln;
      b._live.appendChild(row);
    }
    if (hidden > 0) {
      b._live.appendChild(el('div', 'tc-live-meta', t('tool.liveHidden', { n: hidden })));
    }
    b._live.classList.remove('hidden');
    scrollBottom();
  };
  b.result = (r) => {
    card.classList.remove('running');
    const sp = head.querySelector('.spin');
    if (sp) sp.remove();
    if (name === 'delegate') {
      // delegate 卡片：结果区由子代理明细接管（tool.result 只负责摘除运行态；
      // 明细内容已在 subagent end 事件渲染，这里避免用输出预览覆盖它）
      if (st) st.textContent = r.ok ? t('tool.ok') : t('tool.failed');
      return;
    }
    const ok = r.ok;
    if (st) st.textContent = ok ? t('tool.nchars', { n: r.chars }) : t('tool.failed');
    const lines = (r.preview || []).slice(0, 12).join('\n');
    const out = (r.preview && r.preview.length ? lines : ok ? t('tool.noOutput') : r.error || t('tool.noOutput'));
    b._output = out;
    b._error = !ok;
    b._liveBuf = [];
    b._live.innerHTML = '';
    b._live.classList.add('hidden');
    body.innerHTML = '';
    body.appendChild(el('div', 'tc-output', out));
    if (!ok) {
      body.classList.remove('hidden');
    } else {
      body.classList.add('hidden');
    }
  };
  // 子代理事件驱动更新（delegate 卡片；非 delegate 无操作）：追加明细 + 状态 + 停止按钮。
  // 明细行数上限（防超长子代理把 DOM 撑爆）：超出丢最早、显示省略提示。
  b._subItems = [];
  b._subDropped = 0;
  b._subStop = null;
  const subPaint = () => {
    // 全量重建明细 DOM（含停止按钮；先摘除旧按钮引用）
    if (b._subStop) { b._subStop.remove(); b._subStop = null; }
    body.innerHTML = '';
    if (b._subDropped > 0) body.appendChild(el('div', 'tc-live-meta', t('subagent.earlierDropped', { n: b._subDropped })));
    for (const it of b._subItems) {
      if (it.kind === 'think') body.appendChild(el('div', 'tc-sub-think', `💭 ${it.text}`));
      else if (it.kind === 'tool') body.appendChild(el('div', 'tc-sub-tool', `→ ${it.text}`));
      else body.appendChild(el('div', 'tc-sub-result' + (it.ok === false ? ' err' : ''), `${it.ok === false ? '✗' : '✓'} ${it.text}`));
    }
    const running = card.classList.contains('running');
    const showStop = running && !b._subStopped;
    if (!running) {
      if (b._subStopped) body.appendChild(el('div', 'tc-sub-stopped', t('subagent.stoppedBtn')));
    } else if (showStop) {
      b._subStop = el('button', 'tc-sub-stop', t('subagent.stop'));
      b._subStop.addEventListener('click', (e) => {
        e.stopPropagation();
        b._subStop.disabled = true;
        b._subStop.textContent = t('subagent.stopping');
        fetch(`/api/sessions/${encodeURIComponent(state.session)}/subagents/stop`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seq: data.seq }),
        }).catch(() => {
          if (b._subStop) { b._subStop.disabled = false; b._subStop.textContent = t('subagent.stop'); }
        });
      });
      body.appendChild(b._subStop);
    }
  };
  b.subagent = (ev) => {
    if (name !== 'delegate') return;
    if (ev.type === 'start') {
      if (st) st.textContent = t('subagent.running');
    } else if (ev.type === 'step') {
      const act = ev.tool || t('subagent.thinking');
      if (st) st.textContent = `${act} ${ev.step}/${ev.maxSteps}`;
    } else if (ev.type === 'think') {
      b._subItems.push({ kind: 'think', text: ev.text || '' });
    } else if (ev.type === 'toolStart') {
      b._subItems.push({ kind: 'tool', text: ev.argsPreview || ev.text || '' });
    } else if (ev.type === 'toolEnd') {
      const head0 = ((ev.outputPreview || [])[0] || '').split('\n')[0];
      b._subItems.push({ kind: 'result', text: head0 || (ev.toolOk === false ? t('tool.failed') : t('tool.noOutput')), ok: ev.toolOk !== false });
    } else if (ev.type === 'stopped') {
      b._subStopped = true;
      if (st) st.textContent = t('subagent.stopped');
      if (b._subStop) { b._subStop.remove(); b._subStop = null; }
    } else if (ev.type === 'end') {
      card.classList.remove('running');
      const sp = head.querySelector('.spin');
      if (sp) sp.remove();
      if (st) st.textContent = ev.status === 'ok' ? t('tool.ok') : t('tool.failed');
      if (b._subStop) { b._subStop.remove(); b._subStop = null; }
      body.classList.remove('hidden'); // 完成后展开显示明细（结果比命令重要）
    }
    // 截断：超过 60 条丢最早
    const MAX = 60;
    if (b._subItems.length > MAX) {
      const drop = b._subItems.length - MAX;
      b._subItems.splice(0, drop);
      b._subDropped += drop;
    }
    // 展开（或运行中用户已打开）时实时刷新；head 点击展开后也重绘最新明细
    if (!body.classList.contains('hidden')) subPaint();
  };
  // head 点击展开/收起：原 toggle handler 已存在，delegate 卡片展开后追加重绘最新明细。
  // 仅限 delegate：subPaint 会先清空 body 再画子代理明细，普通工具的 body 由
  // result() 填充（输出预览），对它们调用 subPaint 会把内容擦掉（点击展开空白）。
  if (name === 'delegate') {
    head.addEventListener('click', () => {
      if (!body.classList.contains('hidden')) subPaint();
    });
  }
  return b;
}

/* 从历史消息渲染已完成的 thinking 块（刷新恢复用：reasoning / reasoningMs 已随 assistant
 * 消息持久化）。reasoningMs = 思考耗时毫秒；旧会话（无该字段）→ 用 block 的 finish() 里
 * `_startTime → Date.now()` 兜底（即加载耗时，非原始），或 0。 */
function renderHistoryThinking(sessionId, reasoning, reasoningMs, parent) {
  const b = thinkingBlock(sessionId, parent);
  b._chars = String(reasoning || '').length;
  b._body.textContent = reasoning || '';
  // 有持久化的原始思考耗时 → 覆写 startTimer，让 finish() 算出正确原始耗时
  if (typeof reasoningMs === 'number' && reasoningMs > 0) {
    b._startTime = Date.now() - reasoningMs;
  }
  b.finish();
  return b;
}

/* 从历史消息渲染已完成的工具卡片（刷新恢复用） */
function renderHistoryTool(sessionId, name, argsJson, output, callId, opts = {}) {
  setEmptyState(false);
  // 服务端工具历史（assistant.serverTools 经 OmniTimeline.serverToolsToHistory 映射）：
  // 与实时事件同口径渲染 Open/Find/ReadLink/Search 行；read_link 完成后不展示。
  if (name === 'web_read_link' && opts.server) return makeBlock('tool', sessionId);
  const b = makeBlock('tool', sessionId);
  const wrap = el('div', 'msg');
  const SEARCH_TOOL_NAMES = ['web_search', 'deep_search', 'image_search', 'deep_image_search'];
  const isExplored = name === 'read_file' || name === 'search_code' || name === 'list_directory' || name === 'web_fetch' || name === 'web_open' || name === 'web_find' || SEARCH_TOOL_NAMES.includes(name);
  const isEdit = name === 'write_file' || name === 'edit_file';
  const server = opts.server || null;

  let parsedArgs = {};
  try { parsedArgs = JSON.parse(argsJson || '{}'); } catch {}
  // 重载会话：改前 original 不在 tool args 里，按 callId 从历史接口的 writeDiffs 恢复
  //（落盘 sidecar；新建文件记录 original=null；无记录=老会话/超大文件，走原启发式。
  // 本轮实时渲染走 SSE detail 不受影响）
  if (name === 'write_file' && parsedArgs.original == null && callId) {
    const saved = state.historyCache?.data?.writeDiffs?.[callId];
    if (saved && 'original' in saved) parsedArgs.original = saved.original ?? null;
  }
  const preview = formatToolArgs(name, parsedArgs);
  const outStr = String(output || '');
  const isErr = server ? !server.ok : /^(错误|执行失败|已拦截)/.test(outStr.trim());
  const serverError = server ? (server.error || outStr.trim().split('\n')[0] || '') : (outStr.trim().split('\n')[0] || '');

  if (isExplored) {
    const appendTo = opts.parent || msgList();
    const block = el('div', 'explored-block');
    if (name === 'web_open') {
      const openUrl = String(parsedArgs.url || '');
      const sources = server ? (Array.isArray(server.sources) ? server.sources : []) : (isErr ? [] : parseWebSourcesClient(outStr, 'web_fetch'));
      const status = isErr ? 'failed' : 'done';
      const pages = sources.length
        ? sources.map((s) => ({ url: s.url, title: s.title || sourceHostname(s.url), snippet: s.snippet || '', status }))
        : (openUrl ? [{ url: openUrl, title: openUrl, status }] : []);
      if (opts.area) {
        opts.area.register({ type: 'open', id: callId || b.id, pages, status });
        // 对齐 DeepSeek SourceRegistry prepass：server_tool_use open_page 不登记引用来源编号
      }
      renderOpenBlock(block, pages, { status, detail: isErr ? serverError : '' });
      wrap.appendChild(block);
      appendTo.appendChild(wrap);
      b._card = block;
      return b;
    }
    if (name === 'web_find') {
      const pattern = String(parsedArgs.pattern || parsedArgs.query || preview || '');
      const status = isErr ? 'failed' : 'done';
      if (opts.area) opts.area.register({ type: 'find', id: callId || b.id, patterns: [{ pattern, status }] });
      renderFindBlock(block, [{ pattern, status }], { status, detail: isErr ? serverError : '' });
      wrap.appendChild(block);
      appendTo.appendChild(wrap);
      b._card = block;
      return b;
    }
    if (name === 'web_fetch') {
      const openUrl = String(parsedArgs.url || '');
      const sources = isErr ? [] : parseWebSourcesClient(outStr, name);
      const pages = sources.length
        ? sources.map((s) => ({ url: s.url, title: s.title || sourceHostname(s.url), snippet: s.snippet || '', status: 'done' }))
        : (openUrl ? [{ url: openUrl, title: openUrl, status: isErr ? 'failed' : 'done' }] : []);
      if (opts.area) {
        opts.area.register({ type: 'open', id: callId || b.id, pages, status: isErr ? 'failed' : 'done' });
        // 单一引用注册表：客户端 web_fetch 不登记 Anthropic citation 编号
      }
      renderOpenBlock(block, pages, { status: isErr ? 'failed' : 'done', detail: isErr ? (outStr.trim().split('\n')[0] || '') : '' });
      wrap.appendChild(block);
      appendTo.appendChild(wrap);
      b._card = block;
      return b;
    }
    if (name === 'search_code') {
      const query = String(parsedArgs.query || parsedArgs.q || parsedArgs.pattern || preview || '');
      let matches = 0;
      if (outStr) {
        const m = /(\d+)\s*处/.exec(outStr);
        if (m) matches = parseInt(m[1], 10);
      }
      const label = matches > 0 ? `${query} (${matches})` : query;
      const status = isErr ? 'failed' : 'done';
      if (opts.area) {
        opts.area.register({ type: 'find', id: callId || b.id, patterns: [{ pattern: label, status }] });
      }
      renderFindBlock(block, [{ pattern: label, status }], { status, detail: isErr ? (outStr.trim().split('\n')[0] || '') : '' });
      wrap.appendChild(block);
      appendTo.appendChild(wrap);
      b._card = block;
      return b;
    }
    if (name === 'web_search' || name === 'deep_search' || name === 'image_search' || name === 'deep_image_search') {
      const query = String(parsedArgs.query || parsedArgs.q || preview || '');
      const kind = searchKindFor(name, parsedArgs);
      const sources = server ? (Array.isArray(server.sources) ? server.sources : []) : (isErr ? [] : parseWebSourcesClient(outStr, 'web_search'));
      const status = isErr ? 'failed' : sources.length ? 'done' : 'empty';
      if (opts.area) {
        opts.area.register({
          type: 'search', id: callId || b.id, kind, action: 'search',
          queries: query ? [query] : [], results: sources, status: isErr ? 'failed' : 'done',
        });
        // 单一引用注册表：客户端 web_search 不登记 Anthropic citation 编号
      }
      renderSearchBlock(block, name, sources, {
        status,
        query,
        kind,
        detail: isErr ? serverError : '',
      });
      wrap.appendChild(block);
      appendTo.appendChild(wrap);
      b._card = block;
      return b;
    }
    const headText = name === 'read_file' ? 'Explored — 1 read' : name === 'web_fetch' ? 'Explored — 1 fetch' : 'Explored — 1 search';
    const head = el('div', 'explored-head');
    head.innerHTML = `<span class="explored-icon">→</span><span class="explored-title">${esc(headText)}</span>`;
    const item = el('div', 'explored-item', preview || name);
    item.classList.add('hidden');
    if (isErr) {
      item.classList.add('error');
      const errFirst = outStr.trim().split('\n')[0];
      if (errFirst) item.textContent += ` [${errFirst.slice(0, 120)}]`;
    }
    head.addEventListener('click', () => {
      item.classList.toggle('hidden');
    });
    block.appendChild(head);
    block.appendChild(item);
    wrap.appendChild(block);
    appendTo.appendChild(wrap);
    b._card = block;
    return b;
  }

  if (isEdit) {
    const diffWrap = el('div', 'tc-diff');
    const path = parsedArgs.path || '';
    const isNew = parsedArgs.original == null && parsedArgs.content != null;
    const headPrefix = name === 'edit_file' ? '← Edit' : (isNew ? '← Write' : '← Edit');
    if (!isErr && name === 'edit_file' && window.OmniMarkdown?.renderEditDiff && parsedArgs.old_string != null && parsedArgs.new_string != null) {
      diffWrap.innerHTML = window.OmniMarkdown.renderEditDiff(path, String(parsedArgs.old_string).split('\n'), String(parsedArgs.new_string).split('\n'));
    } else if (!isErr && window.OmniMarkdown?.renderFileDiff && parsedArgs.content != null) {
      diffWrap.innerHTML = window.OmniMarkdown.renderFileDiff(parsedArgs.original, parsedArgs.content, path);
    } else {
      diffWrap.innerHTML = `<div class="md-diff-wrap"><div class="md-diff-head-title">${headPrefix} ${esc(path)}</div><pre class="tc-output">${esc(outStr)}</pre></div>`;
    }
    wrap.appendChild(diffWrap);
    msgList().appendChild(wrap);
    b._card = diffWrap;
    return b;
  }

  const card = el('div', 'tool-card');
  const head = el('div', 'tc-head');
  if (name === 'run_command') {
    const cmd = (parsedArgs.command || preview || '').trim().replace(/^●\s*Bash\(/, '').replace(/\)$/, '').replace(/^\$\s*/, '');
    head.innerHTML = `<span class="tool-prompt">$</span> <span class="tool-cmd">${esc(cmd)}</span>`;
  } else {
    head.appendChild(el('span', 'tc-cmd', name || 'tool'));
    const st = el('span', 'tc-state');
    const chars = outStr.length;
    const charsTxt = isErr ? t('tool.failed') : (chars ? t('tool.nchars', { n: chars }) : t('tool.noOutput'));
    st.textContent = preview ? `${preview} · ${charsTxt}` : charsTxt;
    head.appendChild(st);
  }
  const body = el('div', 'tc-body');
  if (!isErr) body.classList.add('hidden');
  head.addEventListener('click', () => {
    body.classList.toggle('hidden');
  });
  const lines = outStr ? outStr.split('\n').slice(0, 12).join('\n') : t('tool.noOutput');
  body.appendChild(el('div', 'tc-output', lines));
  card.appendChild(head); card.appendChild(body);
  wrap.appendChild(card);
  msgList().appendChild(wrap);
  b._card = card;
  return b;
}

/* 工具参数预览（与实时 formatToolCall 一致） */
function formatToolArgs(name, a) {
  if (name === 'run_command' && a.command) return '$ ' + a.command.slice(0, 120);
  if ((name === 'read_file' || name === 'write_file' || name === 'edit_file') && a.path) return a.path;
  if (name === 'list_directory' && a.path) return a.path;
  if (name === 'search_code' && a.pattern) return a.pattern;
  if (name === 'web_fetch' && a.url) return `* Fetch ${a.url}`;
  if (name === 'web_open' && a.url) return `* Open ${a.url}`;
  if (name === 'web_find' && a.pattern) return `* Find ${a.pattern}${a.url ? ` @ ${a.url}` : ''}`;
  if (name === 'web_read_link' && a.url) return `* Read ${a.url}`;
  if (name === 'web_search' && a.query) return `${a.deep === true ? '* Deep search' : '* Search'} ${a.query}`;
  if (name === 'deep_search' && a.query) return `* Deep search ${a.query}`;
  if (name === 'image_search' && a.query) return `* Image search ${a.query}`;
  if (name === 'deep_image_search' && a.query) return `* Deep image search ${a.query}`;
  if (name === 'skill' && a.name) return `* Skill ${a.name}`;
  if (name === 'ask_user' && a.question) return `? ${String(a.question).split('\n').map((l) => l.trim()).find(Boolean) || ''}`;
  if (name === 'delegate' && a.task) return `→ ${a.agent ? `${a.agent} · ` : ''}${String(a.task).split('\n').map((l) => l.trim()).find(Boolean) || ''}`.slice(0, 120);
  if (name === 'diagnose') return `* Check ${a.scope || 'all'}`;
  if (name === 'todo_write' && Array.isArray(a.todos)) {
    const done = a.todos.filter((t) => t && typeof t === 'object' && t.status === 'completed').length;
    return `☑ ${done}/${a.todos.length} 完成`;
  }
  if (name === 'memory_search' && a.query) return `* Recall ${a.query}`;
  if (name === 'memory_read' && a.path) return `* Memory ${a.path}`;
  return JSON.stringify(a).slice(0, 120);
}

/* meta 行（统计） */
function metaLine(sessionId, parts) {
  const b = makeBlock('meta', sessionId);
  const wrap = el('div', 'meta-line');
  parts.forEach((p) => wrap.appendChild(el('code', '', p)));
  msgList().appendChild(wrap);
  scrollBottom();
  return b;
}

/* 交互卡片（审批 / 提问），渲染在输入区上方 */
function sessionLabel(sid) {
  const s = state.sessions.find((x) => x.id === sid);
  if (s?.title) return s.title;
  if (s?.project) return s.project.split('/').filter(Boolean).pop() || s.project;
  return String(sid || '').slice(0, 8) || t('session.unknown');
}
function normalizeInteractionQuestions(ev) {
  if (Array.isArray(ev.questions) && ev.questions.length) {
    return ev.questions.map((q) => ({
      question: String(q.question || ''),
      header: q.header ? String(q.header) : '',
      multiple: q.multiple === true,
      options: (Array.isArray(q.options) ? q.options : [])
        .map((o) => (typeof o === 'string'
          ? { label: o, description: '' }
          : { label: String(o?.label ?? o?.title ?? o?.value ?? ''), description: o?.description ? String(o.description) : '' }))
        .filter((o) => o.label),
    })).filter((q) => q.question);
  }
  return [{
    question: String(ev.question || ''),
    header: '',
    multiple: ev.multiple === true,
    options: (Array.isArray(ev.options) ? ev.options : []).map((o) => ({ label: String(o), description: '' })),
  }];
}
function interactionCard(ev) {
  if (state.waiters.has(`${ev.sessionId}:${ev.type}:${ev.id}`)) return;
  ensureBotExpanded();
  const b = makeBlock(ev.type, ev.sessionId);
  b.sid = ev.sessionId; b.id = ev.id;
  const card = el('div', `interaction-card ${ev.type}`);
  const head = el('div', 'ic-head');
  const isOther = ev.sessionId && ev.sessionId !== state.session;
  head.textContent = ev.type === 'approval' ? t('approval.head') : t('ask.head');
  if (isOther) {
    head.appendChild(el('span', 'ic-session', t('approval.fromSession', { name: sessionLabel(ev.sessionId) })));
  }
  const body = el('div', 'ic-body');

  if (ev.type === 'approval') {
    body.appendChild(el('div', 'ic-question', ev.reason));
    const meta = el('div', 'ic-meta', ev.summary);
    meta.title = t('approval.confirmTitle');
    body.appendChild(meta);
    const acts = el('div', 'ic-actions');
    const allow = el('button', 'primary', t('approval.allow'));
    allow.type = 'button';
    const remember = el('button', 'secondary-button', t('approval.remember'));
    remember.type = 'button';
    const deny = el('button', 'danger', t('approval.deny'));
    deny.type = 'button';
    const feedbackToggle = el('button', 'danger', t('approval.denyFeedback'));
    feedbackToggle.type = 'button';
    const btns = [feedbackToggle, deny, remember, allow];
    const fbWrap = el('div', 'approval-feedback hidden');
    const fbInput = el('input');
    fbInput.type = 'text';
    fbInput.className = 'approval-feedback-input';
    fbInput.placeholder = t('approval.feedbackPlaceholder');
    const fbSend = el('button', 'danger');
    fbSend.type = 'button';
    fbSend.textContent = t('approval.feedbackSend');
    const fbCancel = el('button', 'secondary-button');
    fbCancel.type = 'button';
    fbCancel.textContent = t('ask.cancel');
    const fbBtns = [fbSend, fbCancel];
    fbCancel.addEventListener('click', () => {
      fbWrap.classList.add('hidden');
      fbInput.value = '';
    });
    fbInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); fbSend.click(); }
      else if (e.key === 'Escape') { e.stopPropagation(); fbWrap.classList.add('hidden'); fbInput.value = ''; }
    });
    allow.addEventListener('click', () => resolveInteraction(b.sid, 'approval', b.id, { allow: true }, [...btns, ...fbBtns]));
    remember.addEventListener('click', () => resolveInteraction(b.sid, 'approval', b.id, { allow: true, remember: true }, [...btns, ...fbBtns]));
    deny.addEventListener('click', () => resolveInteraction(b.sid, 'approval', b.id, { allow: false }, [...btns, ...fbBtns]));
    feedbackToggle.addEventListener('click', () => {
      fbWrap.classList.toggle('hidden');
      if (!fbWrap.classList.contains('hidden')) fbInput.focus();
    });
    fbSend.addEventListener('click', () => {
      const feedback = fbInput.value.trim();
      resolveInteraction(b.sid, 'approval', b.id, { allow: false, ...(feedback ? { feedback } : {}) }, [...btns, ...fbBtns]);
    });
    acts.append(feedbackToggle, deny, remember, allow);
    body.appendChild(acts);
    fbWrap.append(fbInput, fbSend, fbCancel);
    body.appendChild(fbWrap);
  } else {
    // 多问题工作流（OpenCode question / Codex request_user_input 对等）：
    // 逐题作答（进度 n/total、header、选项描述、单选/多选、自定义输入），← 上一题保留草稿，提交 answers 矩阵。
    const questions = normalizeInteractionQuestions(ev);
    const drafts = questions.map(() => ({ selected: new Set(), custom: '' }));
    const answers = questions.map(() => []);
    let qIndex = 0;
    const paintAsk = () => {
      body.innerHTML = '';
      const q = questions[qIndex] || { question: ev.question || '', options: [], multiple: false, header: '' };
      if (questions.length > 1) {
        const progress = el('div', 'ic-progress');
        progress.textContent = t('ask.progress', { n: qIndex + 1, total: questions.length }) + (q.header ? ` · ${q.header}` : '');
        body.appendChild(progress);
      }
      body.appendChild(el('div', 'ic-question', q.question));
      const draft = drafts[qIndex];
      const opts = el('div', 'ask-options');
      const custom = el('div', 'ask-custom');
      const inp = el('input');
      inp.type = 'text';
      inp.className = 'ask-custom-input';
      inp.placeholder = t('ask.customPlaceholder');
      inp.value = draft.custom || '';
      const acts = el('div', 'ic-actions ask-actions');
      const btns = [];
      const updateSubmitState = () => {
        const has = draft.selected.size > 0 || inp.value.trim().length > 0;
        submit.disabled = !has && !(questions.length > 1);
      };
      const syncOptions = () => {
        opts.querySelectorAll('.ask-option').forEach((r, j) => {
          const on = draft.selected.has(j);
          r.classList.toggle('selected', on);
          r.setAttribute('aria-checked', on ? 'true' : 'false');
        });
      };
      q.options.forEach((opt, i) => {
        const row = el('button', 'ask-option');
        row.type = 'button';
        row.setAttribute('role', q.multiple ? 'checkbox' : 'radio');
        row.setAttribute('aria-checked', 'false');
        row.innerHTML = `<span class="checkbox" aria-hidden="true"></span><span class="opt-text">${esc(opt.label)}</span>${opt.description ? `<span class="opt-desc">${esc(opt.description)}</span>` : ''}`;
        row.addEventListener('click', () => {
          if (q.multiple) {
            if (draft.selected.has(i)) draft.selected.delete(i);
            else draft.selected.add(i);
          } else {
            if (draft.selected.has(i)) draft.selected.delete(i);
            else { draft.selected.clear(); draft.selected.add(i); }
          }
          syncOptions();
          updateSubmitState();
        });
        opts.appendChild(row);
      });
      syncOptions();
      body.appendChild(opts);
      custom.appendChild(inp);
      inp.addEventListener('input', () => { draft.custom = inp.value; updateSubmitState(); });
      inp.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') { e.preventDefault(); if (!submit.disabled) submit.click(); }
      });
      const cancel = el('button', '', t('ask.cancel'));
      cancel.type = 'button';
      cancel.addEventListener('click', () => resolveInteraction(b.sid, 'ask', b.id, null, btns));
      btns.push(cancel);
      if (questions.length > 1 && qIndex > 0) {
        const back = el('button', 'secondary-button', t('ask.back'));
        back.type = 'button';
        back.addEventListener('click', () => {
          draft.custom = inp.value;
          qIndex = Math.max(0, qIndex - 1);
          paintAsk();
        });
        btns.push(back);
        acts.appendChild(back);
      }
      const submit = el('button', 'primary', questions.length > 1 && qIndex < questions.length - 1 ? t('ask.next') : t('ask.confirm'));
      submit.type = 'button';
      btns.push(submit);
      submit.addEventListener('click', () => {
        draft.custom = inp.value;
        const picked = [];
        q.options.forEach((opt, i) => { if (draft.selected.has(i)) picked.push(opt.label); });
        if (draft.custom.trim()) picked.push(draft.custom.trim());
        if (picked.length === 0 && !(questions.length > 1)) return;
        answers[qIndex] = picked;
        if (qIndex < questions.length - 1) {
          qIndex += 1;
          paintAsk();
          return;
        }
        const flat = answers.flat();
        resolveInteraction(b.sid, 'ask', b.id, { answers, choices: flat.length ? flat : null }, btns);
      });
      updateSubmitState();
      acts.appendChild(cancel);
      acts.appendChild(submit);
      custom.appendChild(acts);
      body.appendChild(custom);
      // keep original order: cancel/back + submit already appended; remove duplicate cancel? no
      const first = opts.querySelector('.ask-option.selected') || inp;
      if (first && first.focus) first.focus();
    };
    paintAsk();
  }

  card.appendChild(head); card.appendChild(body);
  $('#interaction-stack').appendChild(card);
  b.el = card;
  b.head = head;
  state.waiters.set(`${ev.sessionId}:${ev.type}:${b.id}`, b);
  return b;
}
function removeInteractionCard(b) {
  b.el.remove();
  state.waiters.delete(`${b.sid}:${b.type}:${b.id}`);
}
function clearWaitersForSession(sid) {
  for (const [, card] of [...state.waiters.entries()]) {
    if (card.sid === sid) removeInteractionCard(card);
  }
}
function updateWaiterHeaders() {
  for (const [, b] of state.waiters) {
    if (!b.head) continue;
    const isOther = b.sid && b.sid !== state.session;
    const oldSub = b.head.querySelector('.ic-session');
    if (isOther) {
      const txt = t('approval.fromSession', { name: sessionLabel(b.sid) });
      if (oldSub) oldSub.textContent = txt;
      else b.head.appendChild(el('span', 'ic-session', txt));
    } else if (oldSub) {
      oldSub.remove();
    }
  }
}

function resolveInteraction(sid, type, id, value, btns = []) {
  btns.forEach((b) => { if (b) b.disabled = true; });
  const url = type === 'approval'
    ? `/api/sessions/${sid}/approval`
    : `/api/sessions/${sid}/ask`;
  let payload;
  if (type === 'approval') {
    payload = value && typeof value === 'object' ? { approvalId: id, ...value } : { approvalId: id, allow: value };
  } else {
    payload = value && typeof value === 'object' && !Array.isArray(value)
      ? { askId: id, ...value }
      : { askId: id, choices: value };
  }
  return api(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }).catch((e) => {
    btns.forEach((b) => { if (b) b.disabled = false; });
    notify(e.message || String(e), 'error');
    console.error('resolve failed', e);
  });
}

/* ---------------- 会话管理 ---------------- */
/** DeepSeek chat-demo sessionGroups.ts 对等：按本地零点划分 今天 / 昨天 / 7 天内 / 30 天内 / 按月 */
function sessionTimeBucket(updated, now) {
  const DAY = 86_400_000;
  const startOfDay = (time) => new Date(time).setHours(0, 0, 0, 0);
  const diff = Math.floor((now - startOfDay(updated || 0)) / DAY);
  if (diff <= 0) return { key: 'today', label: t('session.timeToday') };
  if (diff <= 1) return { key: 'yesterday', label: t('session.timeYesterday') };
  if (diff < 7) return { key: '7days', label: t('session.time7days') };
  if (diff < 30) return { key: '30days', label: t('session.time30days') };
  const d = new Date(updated || 0);
  const key = Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  return { key, label: key };
}
/** 工作区内会话行投影：置顶项保持置顶在前且不参与时间分桶，其余按时间连续分桶插入标题 */
function groupedSessionRows(items, now) {
  const rows = [];
  let currentKey = null;
  for (const s of items) {
    if (s.pinned) { rows.push({ item: s, label: null }); continue; }
    const bucket = sessionTimeBucket(s.updated || s.created, now);
    if (bucket.key !== currentKey) {
      currentKey = bucket.key;
      rows.push({ label: bucket.label || null });
    }
    rows.push({ item: s, label: null });
  }
  return rows;
}
function renderSessionList() {
  const list = $('#session-list');
  list.innerHTML = '';
  const filter = state.sessionFilter.trim().toLowerCase();
  const matched = filter ? state.sessions.filter((s) => (s.title || s.id).toLowerCase().includes(filter)) : state.sessions;
  const archivedCount = state.sessions.filter((s) => s.archived).length;
  // 归档会话默认隐藏（底部「已归档 (N)」切换显示）
  const all = matched.filter((s) => state.showArchived || !s.archived);
  $('#session-count').textContent = String(state.sessions.length - archivedCount);
  if (!all.length) {
    list.appendChild(el('div', 'empty', filter ? t('empty.searchSessions') : t('empty.sessions')));
    if (!archivedCount) return;
  }

  // 按工作区分组（组=工作区，组内元素=会话）；当前工作区组排最前且默认展开
  const cwd = state.status?.cwd || '';
  const groups = new Map();
  for (const s of all) {
    const p = s.project || t('ws.unknown');
    if (!groups.has(p)) groups.set(p, []);
    groups.get(p).push(s);
  }
  const projects = [...groups.keys()].sort((a, b) => {
    if (a === cwd) return -1;
    if (b === cwd) return 1;
    return (groups.get(b)[0].updated || 0) - (groups.get(a)[0].updated || 0);
  });

  for (const project of projects) {
    const items = groups.get(project).sort((a, b) => {
      const ap = a.pinned ? 1 : 0;
      const bp = b.pinned ? 1 : 0;
      if (ap !== bp) return bp - ap;
      return (b.updated || 0) - (a.updated || 0);
    });
    const isCwd = project === cwd;
    const expanded = state.expandedGroups.has(project) || (isCwd && !state.expandedGroups.has(`!${project}`));
    // 组头：sticky 吸顶（iOS insetGrouped 风格），独立于组容器
    const head = el('button', 'ws-section-head' + (isCwd ? ' current' : '') + (expanded ? ' expanded' : ''));
    head.type = 'button';
    head.title = project;
    const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chev.setAttribute('class', 'ws-chev');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-chevron-down');
    chev.appendChild(use);
    head.appendChild(chev);
    const ficon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    ficon.setAttribute('class', 'ws-gicon');
    const fuse = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    fuse.setAttribute('href', '#i-folder');
    ficon.appendChild(fuse);
    head.appendChild(ficon);
    head.appendChild(el('span', 'ws-gname', projectName(project)));
    head.appendChild(el('span', 'ws-gcount', String(items.length)));
    const addBtn = el('span', 'ws-gadd', '＋');
    addBtn.title = t('ws.newIn', { name: projectName(project) });
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (workspacePrefix) switchWorkspace(project).then(() => newSession()).catch((err) => notify(t('err.workspaceSwitch', { msg: err.message }), 'error'));
      else newSession(project).catch((err) => notify(t('err.workspaceSwitch', { msg: err.message }), 'error'));
    });
    head.appendChild(addBtn);
    const moreBtn = el('span', 'ws-gadd', '⋯');
    moreBtn.title = t('ws.actions');
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      showWorkspaceActions(e, project, items.length);
    });
    head.appendChild(moreBtn);
    head.addEventListener('click', () => {
      if (expanded) state.expandedGroups.delete(project) || state.expandedGroups.add(`!${project}`);
      else state.expandedGroups.delete(`!${project}`) || state.expandedGroups.add(project);
      renderSessionList();
    });
    list.appendChild(head);

    if (!expanded) continue;
    // 组内容圆角容器（iOS insetGrouped 分组背景）；组内按 DeepSeek 时间分桶（置顶优先后其余分桶）
    const body = el('div', 'ws-section-body');
    const now = Date.now();
    for (const row of groupedSessionRows(items, now)) {
      if (row.label !== null) {
        body.appendChild(el('div', 'session-time-label', row.label));
        continue;
      }
      const s = row.item;
      const item = el('div', 'session-item' + (s.id === state.session ? ' active' : ''));
      if (s.archived) item.classList.add('archived');
      // 运行中：不加绿点——左侧竖条改为彩色呼吸（.running::before；当前会话仍以背景高亮区分）
      if (state.runningSessions.has(s.id) || state._localRunning.has(s.id)) item.classList.add('running');
      const d = new Date(s.updated || s.created);
      const ts = state.language === 'en'
        ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ` ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
        : `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const copy = el('div', 'session-copy');
      copy.appendChild(el('div', 'stitle', `${s.pinned ? '★ ' : ''}${s.title || t('session.new')}`));
      const meta = el('div', 'smeta');
      meta.appendChild(el('span', '', t('session.msgCount', { n: s.messages || 0 })));
      meta.appendChild(el('span', '', ts));
      copy.appendChild(meta);
      item.appendChild(copy);
      const unreadNotes = state.notifications.filter((n) => !n.read && n.sessionId === s.id);
      if (unreadNotes.length) {
        const unreadBadge = el('span', 'session-unread');
        const uniqCats = [...new Set(unreadNotes.map((n) => n.category))];
        unreadBadge.textContent = uniqCats.slice(0, 2).map((c) => NOTIF_ICONS[c] || '•').join('');
        unreadBadge.title = t('notif.unread', { n: unreadNotes.length });
        item.appendChild(unreadBadge);
      }
      const more = el('span', 'session-more', '⋯');
      more.title = t('session.actions');
      more.addEventListener('click', (e) => {
        e.stopPropagation();
        showSessionActions(e, s);
      });
      item.appendChild(more);
      // 点击跨工作区的会话：直接加载（会话级 cwd 独立绑定，不切全局工作区；共享 Server 路由切换由 selectSession 处理）
      item.addEventListener('click', () => {
        selectSession(s.id).catch((e) => console.error(e));
      });
      body.appendChild(item);
    }
    list.appendChild(body);
  }
  // 底部：归档切换（默认隐藏归档会话）
  if (archivedCount > 0) {
    const foot = el('button', 'archived-toggle', `${state.showArchived ? '▾' : '▸'} ${t('session.archived')} (${archivedCount})`);
    foot.type = 'button';
    foot.addEventListener('click', () => { state.showArchived = !state.showArchived; renderSessionList(); });
    list.appendChild(foot);
  }
}

/** 工作区分组显示名：目录 basename（根目录显示 /）；未知工作区显示翻译占位 */
function projectName(p) {
  if (!p || p === t('ws.unknown')) return p || t('ws.unknown');
  const parts = p.split('/').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '/';
}

/* ---------------- 会话操作（⋯ 菜单：重命名 / 删除） ---------------- */
function closeSessionActions() {
  document.querySelectorAll('.ctx-menu').forEach((m) => m.remove());
  document.removeEventListener('click', closeSessionActions, true);
  document.removeEventListener('keydown', escSessionActions, true);
}
function escSessionActions(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeSessionActions();
  }
}
function positionContextMenu(menu, e) {
  const rect = menu.getBoundingClientRect();
  const x = Math.max(8, Math.min(e.clientX, window.innerWidth - rect.width - 8));
  const y = Math.max(8, Math.min(e.clientY, window.innerHeight - rect.height - 8));
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
}

/* —— 会话动作菜单（chat-title 点击 / ⋯ 共用）+ 分叉 / 检查点 / 收件箱 —— */
function showChatActions(e) {
  closeSessionActions();
  if (!state.session) return;
  const sid = state.session;
  const menu = el('div', 'ctx-menu');
  const mk = (label, fn, extraCls = '') => {
    const b = el('button', 'ctx-item' + (extraCls ? ' ' + extraCls : ''), label);
    b.type = 'button';
    b.addEventListener('click', () => { closeSessionActions(); fn(sid); });
    return b;
  };
  const ren = mk(t('session.rename'), async (id) => {
    const title = await uiPrompt(t('session.titlePrompt'), $('#chat-title').textContent || '');
    if (title === null || !title.trim()) return;
    try {
      await api(`/api/sessions/${id}/rename`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: title.trim() }) });
      $('#chat-title').textContent = title.trim();
      refreshSessions().catch(() => {});
    } catch (err) {
      notify(t('err.rename', { msg: err.message }), 'error');
    }
  });
  const forkB = mk(t('session.fork'), (id) => openForkDialog({ id }));
  const exp = mk(t('session.export'), (id) => openExportDialog(id));
  const rw = mk(t('session.rewind'), (id) => openRewindModal(id));
  const del = mk(t('session.delete'), async (id) => {
    if (!(await uiConfirm(t('session.deleteConfirm')))) return;
    await api(`/api/sessions/${id}/delete`, { method: 'DELETE' }).catch((err) => notify(t('err.delete', { msg: err.message }), 'error'));
  }, 'danger');
  menu.append(ren, forkB, exp, rw, del);
  document.body.appendChild(menu);
  positionContextMenu(menu, e);
  setTimeout(() => {
    document.addEventListener('click', closeSessionActions, true);
    document.addEventListener('keydown', escSessionActions, true);
  }, 0);
}

/** 动态模态框（Esc 由全局处理器按 .modal.dynamic-modal 栈关闭；overlay 点击关闭） */
function openDynamicModal(titleText, opts = {}) {
  if (opts.replaceExisting !== false) {
    [...document.querySelectorAll('.modal.dynamic-modal:not(.hidden)')].forEach((m) => {
      if (m._closeModal) m._closeModal(); else m.remove();
    });
  }
  ensureBotExpanded();
  closeAllComposerPops();
  const overlay = el('div', 'modal dynamic-modal');
  const card = el('div', 'modal-card' + (opts.cardClass ? ' ' + opts.cardClass : ''));
  const head = el('div', 'modal-head');
  head.appendChild(el('h2', '', titleText));
  const closeBtn = el('button', 'icon-button');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', t('export.close'));
  closeBtn.title = t('export.close');
  closeBtn.innerHTML = '<svg><use href="#i-x"/></svg>';
  head.appendChild(closeBtn);
  const body = el('div', 'modal-body');
  body.style.padding = '0';
  card.append(head, body);
  overlay.appendChild(card);
  document.body.appendChild(overlay);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    overlay.remove();
    if (typeof opts.onClose === 'function') opts.onClose();
  };
  overlay._closeModal = close;
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  return { overlay, card, body, close, titleEl: head.querySelector('h2') };
}

/** 会话导出（OpenCode dialog-export-options / dialog-export-result 对等）
 *  格式 Markdown/JSON、位置 project/temp、Markdown 思考/工具开关、JSON 脱敏；复制或保存到文件。 */
function sessionExportQuery(st) {
  return new URLSearchParams({
    format: st.format,
    thinking: st.thinking ? '1' : '0',
    tools: st.tools ? '1' : '0',
    sanitize: st.sanitize ? '1' : '0',
  }).toString();
}
async function fetchSessionExportText(sessionId, st) {
  const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/export?${sessionExportQuery(st)}`);
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return res.text();
}
function showExportResult(filePath) {
  const modal = openDynamicModal(t('export.resultTitle'), { cardClass: 'export-modal-card' });
  const pathEl = el('div', 'export-result-path');
  pathEl.textContent = `${t('export.saved')} ${filePath}`;
  const footer = el('div', 'export-footer');
  const hint = el('span', 'export-hint', t('export.copyPath'));
  const copyBtn = el('button', 'secondary-button', t('export.copyPath'));
  copyBtn.type = 'button';
  copyBtn.addEventListener('click', () => {
    copyText(filePath || '');
    copyBtn.textContent = `✓ ${t('export.pathCopied')}`;
  });
  const closeBtn = el('button', 'primary-button', t('export.close'));
  closeBtn.type = 'button';
  closeBtn.addEventListener('click', () => modal.close());
  const actions = el('div', 'export-actions');
  actions.append(copyBtn, closeBtn);
  footer.append(hint, actions);
  modal.body.append(pathEl, footer);
  copyBtn.focus?.();
}
function openExportDialog(sessionOrId) {
  const sid = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId?.id;
  if (!sid) return;
  const st = { format: 'markdown', location: 'project', thinking: true, tools: true, sanitize: false, selected: 'format' };
  let onKey = null;
  const modal = openDynamicModal(t('export.title'), {
    cardClass: 'export-modal-card',
    onClose: () => { if (onKey) document.removeEventListener('keydown', onKey, true); },
  });
  const rowsEl = el('div', 'export-options');
  const footer = el('div', 'export-footer');
  const hint = el('span', 'export-hint', t('export.hint'));
  const copyBtn = el('button', 'secondary-button', t('export.copy'));
  const saveBtn = el('button', 'primary-button', t('export.save'));
  copyBtn.type = 'button';
  saveBtn.type = 'button';
  let rowEls = [];
  const optionList = () => {
    const include = (v) => t(v ? 'export.include' : 'export.exclude');
    const list = [
      { id: 'format', title: t('export.format'), value: st.format === 'markdown' ? t('export.markdown') : t('export.json') },
      { id: 'location', title: t('export.location'), value: st.location === 'project' ? t('export.project') : t('export.temp') },
    ];
    if (st.format === 'markdown') {
      list.push({ id: 'thinking', title: t('export.thinking'), value: include(st.thinking), category: t('export.options') });
      list.push({ id: 'tools', title: t('export.tools'), value: include(st.tools), category: '' });
    } else {
      list.push({ id: 'sanitize', title: t('export.sanitize'), value: t(st.sanitize ? 'export.on' : 'export.off'), category: t('export.options') });
    }
    return list;
  };
  const renderRows = () => {
    rowsEl.innerHTML = '';
    rowEls = [];
    const list = optionList();
    if (!list.some((r) => r.id === st.selected)) st.selected = list[0].id;
    let lastCat = null;
    list.forEach((row) => {
      if (row.category && row.category !== lastCat) {
        rowsEl.appendChild(el('div', 'export-category', row.category));
        lastCat = row.category;
      }
      const b = el('button', 'export-row' + (row.id === st.selected ? ' selected' : ''));
      b.type = 'button';
      b.dataset.row = row.id;
      b.appendChild(el('span', 'export-row-label', row.title));
      b.appendChild(el('span', 'export-row-value', row.value));
      b.addEventListener('click', () => { st.selected = row.id; changeRow(row.id); });
      rowsEl.appendChild(b);
      rowEls.push({ id: row.id, el: b });
    });
  };
  const changeRow = (id) => {
    if (id === 'format') {
      st.format = st.format === 'markdown' ? 'json' : 'markdown';
      if (st.selected === 'thinking' || st.selected === 'tools' || st.selected === 'sanitize') st.selected = 'format';
    } else if (id === 'location') st.location = st.location === 'project' ? 'temp' : 'project';
    else if (id === 'thinking') st.thinking = !st.thinking;
    else if (id === 'tools') st.tools = !st.tools;
    else if (id === 'sanitize') st.sanitize = !st.sanitize;
    renderRows();
  };
  const moveSel = (delta) => {
    const ids = rowEls.map((r) => r.id);
    if (!ids.length) return;
    const i = Math.max(0, ids.indexOf(st.selected));
    st.selected = ids[(i + delta + ids.length) % ids.length];
    renderRows();
  };
  const doCopy = async () => {
    try {
      const text = await fetchSessionExportText(sid, st);
      copyText(text);
      notify(t('export.copied'), 'success');
      modal.close();
    } catch (e) { notify(t('export.failed', { msg: e.message }), 'error'); }
  };
  const doSave = async () => {
    try {
      const q = `${sessionExportQuery(st)}&location=${encodeURIComponent(st.location)}`;
      const res = await api(`/api/sessions/${encodeURIComponent(sid)}/export?${q}`);
      modal.close();
      showExportResult(res?.path || '');
    } catch (e) { notify(t('export.failed', { msg: e.message }), 'error'); }
  };
  copyBtn.addEventListener('click', () => { void doCopy(); });
  saveBtn.addEventListener('click', () => { void doSave(); });
  const actions = el('div', 'export-actions');
  actions.append(copyBtn, saveBtn);
  footer.append(hint, actions);
  modal.body.append(rowsEl, footer);
  renderRows();
  onKey = (e) => {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') return;
    if (e.key === 'ArrowDown') { e.preventDefault(); moveSel(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveSel(-1); }
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === ' ') { e.preventDefault(); changeRow(st.selected); }
    else if (e.key === 'Enter') { e.preventDefault(); void doSave(); }
    else if (e.key === 'c' || e.key === 'C') { e.preventDefault(); void doCopy(); }
  };
  document.addEventListener('keydown', onKey, true);
  (rowEls.find((r) => r.id === st.selected)?.el || saveBtn).focus?.();
}

/** 消息级 fork（OpenCode DialogFork / dialog-fork.tsx 对等）：
 *  完整会话或倒序用户消息列表；选中后在指定提问之前分叉，并把该提问（含附件）恢复到新会话输入框。 */
function sessionUserPromptView(m) {
  const parsed = parseUserContent(m?.content);
  const text = String(parsed.text || '').replace(/\s+/g, ' ').trim();
  return { text: text || t('rewind.noText'), attachments: parsed.attachments || [] };
}
function restorePromptToComposer(prompt) {
  if (!prompt) return;
  input.value = prompt.text || '';
  const atts = Array.isArray(prompt.attachments) ? prompt.attachments.map((a) => {
    const out = { ...a, id: attachId() };
    if (out.kind === 'image') out.name = out.name || t('attach.image');
    if (out.kind === 'text' && out.size === undefined && typeof out.content === 'string') out.size = out.content.length;
    if (out.kind === 'path') out.name = out.name || t('attach.path');
    return out;
  }) : [];
  state.attachments = atts;
  renderAttachList();
  autoResize();
  updateComposer();
  input.focus();
  try { input.setSelectionRange(input.value.length, input.value.length); } catch { /* ignore */ }
}
async function forkSessionBefore(sessionId, body) {
  const res = await api(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  await refreshSessions();
  if (res?.id) {
    await selectSession(res.id);
    if (res.prompt) restorePromptToComposer(res.prompt);
    notify(t('fork.done'), 'success');
  }
  return res;
}
async function forkFromMessageIndex(sessionId, msgIndex) {
  if (!sessionId || !Number.isInteger(msgIndex)) return;
  try { await forkSessionBefore(sessionId, { beforeIndex: msgIndex }); }
  catch (e) { notify(t('err.fork', { msg: e.message }), 'error'); }
}
function openForkDialog(s) {
  const sid = typeof s === 'string' ? s : s?.id;
  if (!sid) return;
  const modal = openDynamicModal(t('fork.title'));
  const list = el('div', 'fork-list');
  list.innerHTML = `<div class="fork-pending">${esc(t('rewind.loading'))}</div>`;
  modal.body.appendChild(list);
  api(`/api/sessions/${encodeURIComponent(sid)}/messages`).then((data) => {
    const msgs = Array.isArray(data.messages) ? data.messages : [];
    list.innerHTML = '';
    const pending = el('div', 'fork-pending hidden', t('fork.pending'));
    list.appendChild(pending);
    const run = async (body) => {
      list.querySelectorAll('.fork-row').forEach((n) => { n.disabled = true; });
      pending.classList.remove('hidden');
      try {
        await forkSessionBefore(sid, body);
        modal.close();
      } catch (e) {
        pending.classList.add('hidden');
        list.querySelectorAll('.fork-row').forEach((n) => { n.disabled = false; });
        notify(t('err.fork', { msg: e.message }), 'error');
      }
    };
    const fullRow = el('button', 'fork-row');
    fullRow.type = 'button';
    fullRow.dataset.fork = 'full';
    fullRow.appendChild(el('span', 'fork-row-title', t('fork.full')));
    fullRow.addEventListener('click', () => {
      if (!msgs.length) { notify(t('fork.empty'), 'info'); return; }
      void run({ n: msgs.length });
    });
    list.appendChild(fullRow);
    const users = [];
    msgs.forEach((m, i) => { if (m.role === 'user') users.push({ m, i }); });
    users.reverse().forEach(({ m, i }) => {
      const view = sessionUserPromptView(m);
      const btn = el('button', 'fork-row');
      btn.type = 'button';
      btn.dataset.forkIndex = String(i);
      const title = view.text + (view.attachments.length ? ' ' + t('fork.attachments', { n: view.attachments.length }) : '');
      btn.appendChild(el('span', 'fork-row-title', title));
      const ts = m.created || m.timestamp || m.time;
      if (ts) btn.appendChild(el('span', 'fork-row-time', new Date(ts).toLocaleString()));
      btn.addEventListener('click', () => { void run({ beforeIndex: i }); });
      list.appendChild(btn);
    });
    if (!users.length) list.appendChild(el('div', 'fork-pending', t('fork.empty')));
  }).catch((e) => {
    list.innerHTML = '';
    list.appendChild(el('div', 'fork-pending', t('err.fork', { msg: e.message })));
  });
}

/** /rewind 面板：列出检查点（附与当前工作区差异），三模式回滚 */
function rewindModeLabelWeb(m) {
  if (m === 'chat') return t('rewind.modeChat');
  if (m === 'both') return t('rewind.modeBoth');
  return t('rewind.modeCode');
}
async function openRewindModal(sessionId) {
  closeAllComposerPops();
  ensureBotExpanded();
  $('#rewind-modal').classList.remove('hidden');
  const list = $('#rewind-list');
  list.innerHTML = `<div class="dir-empty">${esc(t('rewind.loading'))}</div>`;
  try {
    const cps = await api(`/api/sessions/${sessionId}/checkpoints`);
    list.innerHTML = '';
    if (!cps.length) {
      list.appendChild(el('div', 'dir-empty', t('rewind.empty')));
      return;
    }
    // 模式选择（三模式，默认仅代码兼容旧行为）
    const modeRow = el('div', 'rewind-modes');
    const modes = [['code', t('rewind.modeCode')], ['chat', t('rewind.modeChat')], ['both', t('rewind.modeBoth')]];
    let curMode = state.rewindMode || 'code';
    const modeBtns = {};
    modes.forEach(([v, label]) => {
      const b = el('button', 'seg-btn' + (v === curMode ? ' active' : ''), label);
      b.type = 'button';
      b.addEventListener('click', () => {
        curMode = v;
        state.rewindMode = v;
        Object.entries(modeBtns).forEach(([k, btn]) => btn.classList.toggle('active', k === v));
      });
      modeBtns[v] = b;
      modeRow.appendChild(b);
    });
    list.appendChild(modeRow);
    [...cps].reverse().forEach((c) => {
      const row = el('div', 'rewind-row');
      const main = el('div', 'rewind-main');
      main.appendChild(el('div', 'rewind-msg', `#${c.index} · ${c.userMessage || t('rewind.noText')}${c.msgCount == null ? ' ' + t('rewind.oldNote') : ''}`));
      const d = c.diff || { add: 0, rem: 0 };
      const diffTxt = d.add + d.rem > 0 ? t('rewind.diff', { n: d.add + d.rem, add: d.add, rem: d.rem }) : t('rewind.same');
      main.appendChild(el('div', 'rewind-meta', `${new Date(c.time).toLocaleString()} · ${t('rewind.files', { n: c.files })} · ${diffTxt}`));
      row.appendChild(main);
      const btn = el('button', 'primary-button', t('rewind.rollback'));
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        if (!(await uiConfirm(t('rewind.confirm', { index: c.index, mode: rewindModeLabelWeb(curMode) })))) return;
        await withBusy(btn, async () => {
          try {
            const r = await api(`/api/sessions/${sessionId}/rewind`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ index: c.index, mode: curMode }),
            });
            $('#rewind-modal').classList.add('hidden');
            if (curMode === 'chat' || curMode === 'both') {
              state.historyCache = null;
              if (state.session === sessionId) await renderSessionHistory(sessionId);
              refreshSessions().catch(() => {});
            }
            const cnt = Array.isArray(r.results) ? r.results.length : c.files;
            notify(t('rewind.done', { index: c.index, mode: rewindModeLabelWeb(curMode), n: cnt }), 'success');
          } catch (err) { notify(t('rewind.failed', { msg: err.message }), 'error'); }
        });
      });
      row.appendChild(btn);
      list.appendChild(row);
    });
  } catch (err) {
    list.innerHTML = '';
    list.appendChild(el('div', 'dir-empty', t('rewind.loadFailed', { msg: err.message })));
  }
}
$('#btn-close-rewind').addEventListener('click', () => $('#rewind-modal').classList.add('hidden'));
$('#rewind-modal').addEventListener('click', (e) => { if (e.target === $('#rewind-modal')) $('#rewind-modal').classList.add('hidden'); });

/**
 * 子代理任务中心（Agent View，1.0 完整版）：`/tasks` 打开。
 * 左侧列出本次会话全部子代理（运行中 + 已完成，含编排 worker）；右侧钻取 transcript
 * 明细，运行中可⏹停止、已完成可「追问续跑」（带原上下文继续，对标 Claude Code
 * 打开 transcript 发 follow-up / Codex 打开 agent thread + steer）。
 */
function openTasksModal() {
  closeAllComposerPops();
  ensureBotExpanded();
  const prev = $('#tasks-modal');
  if (prev) (prev._closeModal ? prev._closeModal() : prev.remove());
  const sid = state.session || '';
  const overlay = el('div', 'modal dynamic-modal');
  overlay.id = 'tasks-modal';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-label', t('tasks.title'));
  const card = el('div', 'modal-card tasks-card');
  const head = el('div', 'modal-head');
  head.appendChild(el('h2', null, t('tasks.title')));
  const x = el('button', 'icon-button', '✕');
  x.type = 'button';
  x.title = t('modal.close');
  x.setAttribute('aria-label', t('modal.close'));
  head.appendChild(x);
  card.appendChild(head);
  const body = el('div', 'modal-body');
  const wrap = el('div', 'tasks-layout');
  const list = el('div', 'tasks-list');
  const detail = el('div', 'tasks-detail');
  wrap.append(list, detail);
  body.appendChild(wrap);
  card.appendChild(body);
  overlay.appendChild(card);
  document.body.appendChild(overlay);

  const icon = (s) => (s === 'running' ? '⠋' : s === 'ok' ? '✓' : s === 'stopped' ? '⏹' : '✗');
  let selectedId = null;
  let closed = false;

  const renderDetail = (task) => {
    detail.innerHTML = '';
    const head2 = el('div', 'tasks-detail-head', `${icon(task.status)} ${task.id} · ${task.name}` +
      (task.model ? ` · ${task.model}` : '') + (task.effort ? ` · ${task.effort}` : '') +
      ` · ${task.steps}/${task.maxSteps} · ${(task.durationMs / 1000).toFixed(1)}s`);
    detail.appendChild(head2);
    if (task.cwd) detail.appendChild(el('div', 'tasks-detail-cwd', task.cwd));
    if (task.task) detail.appendChild(el('div', 'tasks-detail-prompt', task.task));
    if (task.dropped > 0) detail.appendChild(el('div', 'dir-empty', t('tasks.dropped', { n: task.dropped })));
    (task.items || []).forEach((it) => {
      const mark = it.kind === 'think' ? '💭' : it.kind === 'tool' ? (it.ok === false ? '✗' : '→') : '≡';
      const row = el('div', 'tasks-detail-item' + (it.kind === 'think' ? ' is-think' : ''), `${mark} ${it.name ? it.name + ': ' : ''}${it.text}`);
      detail.appendChild(row);
    });
    if (task.result) {
      detail.appendChild(el('div', 'tasks-detail-result', t('tasks.result') + task.result));
    }
    const actions = el('div', 'tasks-detail-actions');
    if (task.status === 'running') {
      const stop = el('button', 'secondary-button danger', t('tasks.stop'));
      stop.type = 'button';
      stop.addEventListener('click', () => withBusy(stop, async () => {
        try {
          await api(`/api/tasks/${encodeURIComponent(task.id)}/stop`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sid }),
          });
          notify(t('tasks.stopped'), 'success');
          refresh(task.id, true);
        } catch (e) { notify(e.message, 'error'); }
      }));
      actions.appendChild(stop);
    } else if (task.resumable) {
      const resumeInput = document.createElement('textarea');
      resumeInput.className = 'cfg-text tasks-resume-input';
      resumeInput.rows = 2;
      resumeInput.placeholder = t('tasks.resumePlaceholder');
      const btn = el('button', 'primary-button', t('tasks.resume'));
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        const message = resumeInput.value.trim();
        if (!message) { notify(t('tasks.resumeEmpty'), 'error'); return; }
        btn.disabled = true;
        btn.textContent = t('tasks.resuming');
        try {
          await api(`/api/tasks/${encodeURIComponent(task.id)}/resume`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: sid, message }),
          });
          notify(t('tasks.resumed'), 'success');
          refresh(task.id, true);
        } catch (e) {
          notify(t('tasks.resumeFailed', { msg: e.message }), 'error');
          btn.disabled = false;
          btn.textContent = t('tasks.resume');
        }
      });
      actions.append(resumeInput, btn);
    } else {
      actions.appendChild(el('div', 'dir-empty', t('tasks.notResumable')));
    }
    detail.appendChild(actions);
  };

  const refresh = async (keepId, silent = false) => {
    if (closed) return;
    if (!silent && !list.children.length) {
      list.innerHTML = `<div class="dir-empty">${esc(t('tasks.loading'))}</div>`;
    }
    let data;
    try {
      data = await api(`/api/tasks${sid ? `?sessionId=${encodeURIComponent(sid)}` : ''}`);
    } catch (err) {
      if (closed) return;
      list.innerHTML = '';
      list.appendChild(el('div', 'dir-empty', t('tasks.loadFailed', { msg: err.message })));
      return;
    }
    if (closed) return;
    const tasks = data.tasks || [];
    const pick = keepId ? tasks.find((x) => x.id === keepId) : (selectedId ? tasks.find((x) => x.id === selectedId) : tasks[tasks.length - 1]);
    if (pick) selectedId = pick.id;
    list.innerHTML = '';
    if (!tasks.length) {
      list.appendChild(el('div', 'dir-empty', t('tasks.empty')));
      detail.innerHTML = '';
      return;
    }
    tasks.forEach((task) => {
      const row = el('div', 'tasks-row' + (task.id === selectedId ? ' active' : ''));
      row.dataset.taskId = task.id;
      const name = el('div', 'tasks-row-name', `${icon(task.status)} ${task.name}` + (task.model ? ` · ${task.model}` : '') + (task.effort ? ` · ${task.effort}` : ''));
      row.appendChild(name);
      const meta = el('div', 'tasks-row-meta',
        task.status === 'running'
          ? t('tasks.runningMeta', { step: task.steps, max: task.maxSteps, sec: (task.durationMs / 1000).toFixed(1) })
          : t('tasks.doneMeta', { step: task.steps, sec: (task.durationMs / 1000).toFixed(1) }));
      row.appendChild(meta);
      row.addEventListener('click', () => {
        selectedId = task.id;
        list.querySelectorAll('.tasks-row').forEach((r) => r.classList.toggle('active', r.dataset.taskId === task.id));
        renderDetail(task);
      });
      list.appendChild(row);
    });
    if (pick) renderDetail(pick);
  };

  const offTasks = bus.on('tasks.changed', (ev) => {
    if (!ev || !ev.sessionId || ev.sessionId === sid) refresh(selectedId, true);
  });
  const closeTasks = () => {
    if (closed) return;
    closed = true;
    offTasks();
    overlay.remove();
  };
  overlay._closeModal = closeTasks;
  x.addEventListener('click', closeTasks);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeTasks(); });
  refresh();
}


/* —— 快捷键弹窗：⌘K 会话切换 + ⌘/ 速查表 —— */
$('#btn-close-sw').addEventListener('click', closeSessionSwitch);
$('#session-switch-modal').addEventListener('click', (e) => { if (e.target === $('#session-switch-modal')) closeSessionSwitch(); });
$('#btn-close-sc').addEventListener('click', () => $('#shortcuts-modal').classList.add('hidden'));
$('#shortcuts-modal').addEventListener('click', (e) => { if (e.target === $('#shortcuts-modal')) $('#shortcuts-modal').classList.add('hidden'); });
// ⌘/ 速查表可搜索：输入即过滤（按功能名/描述/分组/绑定键），点击条目跳到 设置 → 快捷键 对应项
$('#sc-search').addEventListener('input', (e) => { scFilter = e.target.value; openCheatsheet(); });
$('#sw-search').addEventListener('input', (e) => {
  swFilter = e.target.value;
  swSelIdx = 0;
  scheduleSwFileSearch();
  renderSessionSwitch();
});
$('#sw-search').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'ArrowDown') { e.preventDefault(); moveSwSelection(1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); moveSwSelection(-1); }
  else if (e.key === 'Enter') { e.preventDefault(); confirmSwSelection(); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSessionSwitch(); }
});

/** 工作区操作菜单（组头 ⋯）：移除工作区（清单去掉 + 删该区全部会话记录，目录本身不动） */
function showWorkspaceActions(e, project, count) {
  closeSessionActions();
  const menu = el('div', 'ctx-menu');
  const wtBtn = el('button', 'ctx-item', t('ws.worktrees'));
  wtBtn.type = 'button';
  wtBtn.addEventListener('click', () => { closeSessionActions(); openWorktreesModal(); });
  const del = el('button', 'ctx-item danger', t('ws.remove'));
  del.type = 'button';
  del.addEventListener('click', async () => {
    closeSessionActions();
    if (!(await uiConfirm(t('ws.removeConfirm', { name: projectName(project), count })))) return;
    api('/api/workspace/remove', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dir: project }),
    })
      .then(() => refreshStatus())
      .then(() => api('/api/sessions'))
      .then((list) => {
        state.sessions = list;
        const alive = new Set(list.map((x) => x.id));
        for (const [, card] of [...state.waiters.entries()]) {
          if (card.sid && !alive.has(card.sid)) removeInteractionCard(card);
        }
        // 当前打开的会话若属于被移除的工作区，回草稿态
        if (state.session && !state.sessions.some((x) => x.id === state.session)) {
          state.session = null;
          clearPendingMessages();
          clearMessages();
          renderWelcome();
          updateComposer();
          updateStatusText();
        }
        renderSessionList();
      })
      .catch((err) => notify(t('err.remove', { msg: err.message }), 'error'));
  });
  if (!state.status?.cwd || project === state.status.cwd) menu.append(wtBtn);
  menu.append(del);
  document.body.appendChild(menu);
  positionContextMenu(menu, e);
  setTimeout(() => {
    document.addEventListener('click', closeSessionActions, true);
    document.addEventListener('keydown', escSessionActions, true);
  }, 0);
}

/** 定时自动化面板（OpenCode `/automations` 对等）：列表 + 暂停/恢复/立即执行/删除 + 创建 */
function autoFormatTime(ts) {
  if (!ts) return '';
  try { return new Date(ts).toLocaleString(); } catch { return String(ts); }
}
function autoTriggerText(t) {
  if (!t || typeof t !== 'object') return '';
  if (t.type === 'every') return `every ${t.every}`;
  if (t.type === 'at') return `at ${t.at}`;
  if (t.type === 'cron') return `cron ${t.cron}`;
  if (t.type === 'event') return `event ${t.server}/${t.event}`;
  return JSON.stringify(t);
}
function autoActionText(a) {
  if (!a || typeof a !== 'object') return '';
  if (a.type === 'prompt') return `prompt: ${a.prompt}`;
  if (a.type === 'shell') return `shell: ${a.command}`;
  if (a.type === 'code') return `code: ${String(a.code || '').split('\n')[0]}`;
  return JSON.stringify(a);
}
async function openAutomationsModal() {
  const modal = openDynamicModal(t('auto.title'), { cardClass: 'auto-card' });
  const body = modal.body;
  const desc = el('div', 'auto-desc', t('auto.desc'));
  const list = el('div', 'auto-list');
  const form = el('div', 'auto-form');
  const nameIn = document.createElement('input');
  nameIn.className = 'cfg-text';
  nameIn.placeholder = t('auto.newName');
  const trigSel = document.createElement('select');
  trigSel.className = 'cfg-select';
  [['every', 'every'], ['at', 'at'], ['cron', 'cron'], ['event', 'event']].forEach(([v, label]) => {
    const o = document.createElement('option'); o.value = v; o.textContent = label; trigSel.appendChild(o);
  });
  const trigIn = document.createElement('input');
  trigIn.className = 'cfg-text';
  trigIn.value = '5m';
  trigIn.placeholder = t('auto.triggerValue');
  const actSel = document.createElement('select');
  actSel.className = 'cfg-select';
  [['prompt', t('auto.prompt') || 'Prompt'], ['shell', 'Shell'], ['code', 'Code']].forEach(([v, label]) => {
    const o = document.createElement('option'); o.value = v; o.textContent = label; actSel.appendChild(o);
  });
  const actIn = document.createElement('input');
  actIn.className = 'cfg-text';
  actIn.placeholder = t('auto.actionValue');
  const createBtn = el('button', 'primary-button', t('auto.create'));
  createBtn.type = 'button';
  const formRow1 = el('div', 'auto-form-row');
  formRow1.append(nameIn, trigSel, trigIn);
  const formRow2 = el('div', 'auto-form-row');
  formRow2.append(actSel, actIn, createBtn);
  form.append(formRow1, formRow2);
  const foot = el('div', 'export-footer');
  const hint = el('span', 'export-hint', '');
  const refreshBtn = el('button', 'secondary-button', t('wt.refresh'));
  refreshBtn.type = 'button';
  const closeBtn = el('button', 'primary-button', t('export.close'));
  closeBtn.type = 'button';
  closeBtn.addEventListener('click', () => modal.close());
  const actions = el('div', 'export-actions');
  actions.append(refreshBtn, closeBtn);
  foot.append(hint, actions);
  body.append(desc, list, form, foot);
  const render = async () => {
    list.innerHTML = '';
    list.appendChild(el('div', 'dir-empty', t('wt.refresh') + '…'));
    try {
      const dir = state.status?.cwd || '';
      const data = await api(`/api/automations${dir ? `?directory=${encodeURIComponent(dir)}` : ''}`);
      const items = Array.isArray(data?.automations) ? data.automations : [];
      list.innerHTML = '';
      hint.textContent = t('auto.runs', { n: items.length });
      if (!items.length) { list.appendChild(el('div', 'dir-empty', t('auto.empty'))); return; }
      for (const rec of items) {
        const row = el('div', 'auto-item');
        row.dataset.id = rec.id;
        row.dataset.status = rec.status;
        const main = el('div', 'auto-main');
        const title = el('div', 'auto-name');
        title.appendChild(el('span', '', rec.name));
        title.appendChild(el('span', 'auto-badge ' + rec.status, t('auto.status.' + rec.status)));
        title.appendChild(el('span', 'auto-runs', t('auto.runs', { n: rec.runCount || 0 })));
        main.appendChild(title);
        main.appendChild(el('div', 'auto-meta', `${autoTriggerText(rec.trigger)} · ${autoActionText(rec.action)}`));
        const nextTxt = rec.nextDueAt ? t('auto.next', { time: autoFormatTime(rec.nextDueAt) }) : '';
        const lastTxt = rec.lastRunAt ? t('auto.last', { time: autoFormatTime(rec.lastRunAt), outcome: rec.lastOutcome || '' }) : t('auto.never');
        main.appendChild(el('div', 'auto-sub', `${nextTxt}${nextTxt ? ' · ' : ''}${lastTxt}${rec.lastOutput ? ` · ${String(rec.lastOutput).slice(0, 120)}` : ''}`));
        row.appendChild(main);
        const rowActs = el('div', 'auto-actions');
        if (rec.status !== 'done') {
          const toggle = el('button', 'secondary-button', rec.status === 'paused' ? t('auto.resume') : t('auto.pause'));
          toggle.type = 'button';
          toggle.addEventListener('click', async () => {
            try {
              const act = rec.status === 'paused' ? 'resume' : 'pause';
              await api(`/api/automations/${encodeURIComponent(rec.id)}/${act}`, { method: 'POST' });
              notify(t(act === 'resume' ? 'auto.resumed' : 'auto.paused', { name: rec.name }), 'success');
              await render();
            } catch (e) { notify(t('auto.failed', { msg: e.message || String(e) }), 'error'); }
          });
          rowActs.appendChild(toggle);
        }
        if (rec.status === 'active') {
          const runBtn = el('button', 'secondary-button', t('auto.run'));
          runBtn.type = 'button';
          runBtn.addEventListener('click', async () => {
            try {
              const res = await api(`/api/automations/${encodeURIComponent(rec.id)}/run`, { method: 'POST' });
              notify(t('auto.ran', { name: rec.name, outcome: res?.automation?.lastOutcome || 'fired' }), res?.automation?.lastOutcome === 'failed' ? 'error' : 'success');
              await render();
            } catch (e) { notify(t('auto.failed', { msg: e.message || String(e) }), 'error'); }
          });
          rowActs.appendChild(runBtn);
        }
        const delBtn = el('button', 'secondary-button danger', t('auto.delete'));
        delBtn.type = 'button';
        delBtn.addEventListener('click', async () => {
          if (!(await uiConfirm(t('auto.deleteConfirm', { name: rec.name })))) return;
          try {
            await api(`/api/automations/${encodeURIComponent(rec.id)}/delete`, { method: 'POST' });
            notify(t('auto.deleted', { name: rec.name }), 'success');
            await render();
          } catch (e) { notify(t('auto.failed', { msg: e.message || String(e) }), 'error'); }
        });
        rowActs.appendChild(delBtn);
        row.appendChild(rowActs);
        list.appendChild(row);
      }
    } catch (e) {
      list.innerHTML = '';
      list.appendChild(el('div', 'dir-empty error', t('auto.loadFailed', { msg: e.message || String(e) })));
    }
  };
  const doCreate = async () => {
    const name = nameIn.value.trim();
    const tv = trigIn.value.trim();
    const av = actIn.value.trim();
    if (!name || !tv || !av) { notify(t('auto.failed', { msg: 'missing fields' }), 'info'); return; }
    createBtn.disabled = true;
    try {
      let trigger;
      if (trigSel.value === 'every') trigger = { type: 'every', every: tv };
      else if (trigSel.value === 'at') trigger = { type: 'at', at: tv };
      else if (trigSel.value === 'event') {
        const [srv = '', evt = ''] = tv.split(/\s+/);
        trigger = { type: 'event', server: srv, event: evt };
      } else trigger = { type: 'cron', cron: tv };
      const action = actSel.value === 'shell' ? { type: 'shell', command: av }
        : actSel.value === 'code' ? { type: 'code', code: av }
        : { type: 'prompt', prompt: av };
      await api('/api/automations', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, trigger, action, directory: state.status?.cwd || undefined, sessionId: state.session || undefined }),
      });
      notify(t('auto.created', { name }), 'success');
      nameIn.value = '';
      actIn.value = '';
      await render();
    } catch (e) { notify(t('auto.failed', { msg: e.message || String(e) }), 'error'); }
    finally { createBtn.disabled = false; }
  };
  createBtn.addEventListener('click', () => void doCreate());
  refreshBtn.addEventListener('click', () => void render());
  await render();
  nameIn.focus();
}

/** 托管 worktree 面板（Codex managed worktree / OpenCode Worktrees 对等）：列表/新建/切换/删除 */
async function openWorktreesModal() {
  const modal = openDynamicModal(t('wt.title'), { cardClass: 'wt-card' });
  const body = modal.body;
  const desc = el('div', 'wt-desc', t('wt.desc'));
  const createRow = el('div', 'wt-create');
  const nameInput = document.createElement('input');
  nameInput.type = 'text';
  nameInput.className = 'cfg-text';
  nameInput.placeholder = t('wt.namePlaceholder');
  nameInput.autocomplete = 'off';
  nameInput.spellcheck = false;
  const createBtn = el('button', 'primary-button', t('wt.create'));
  createBtn.type = 'button';
  createRow.append(nameInput, createBtn);
  const meta = el('div', 'wt-meta');
  const listEl = el('div', 'wt-list');
  const foot = el('div', 'export-footer');
  const hint = el('span', 'export-hint', '');
  const refreshBtn = el('button', 'secondary-button', t('wt.refresh'));
  refreshBtn.type = 'button';
  const closeBtn = el('button', 'primary-button', t('export.close'));
  closeBtn.type = 'button';
  closeBtn.addEventListener('click', () => modal.close());
  const actions = el('div', 'export-actions');
  actions.append(refreshBtn, closeBtn);
  foot.append(hint, actions);
  body.append(desc, createRow, meta, listEl, foot);
  /** 会话级 worktree 绑定：有活动会话时只改该会话 cwd（其它会话可并行），无会话回退全局工作区切换 */
  const activateWorktree = async (targetPath) => {
    if (state.session) {
      const res = await api(`/api/sessions/${encodeURIComponent(state.session)}/workspace`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dir: targetPath }),
      });
      const cwd = (res && res.cwd) || targetPath;
      const s = state.sessions.find((x) => x.id === state.session);
      if (s) s.project = cwd;
      try { renderSessionList(); } catch { /* ignore */ }
      await refreshStatus().catch(() => {});
      return;
    }
    await switchWorkspace(targetPath);
  };
  const render = async () => {
    listEl.innerHTML = '';
    listEl.appendChild(el('div', 'dir-empty', t('wt.refresh') + '…'));
    try {
      const info = await api('/api/worktrees');
      listEl.innerHTML = '';
      if (info.root) meta.textContent = t('wt.root', { root: info.root });
      else meta.textContent = t('wt.notRepo');
      const list = Array.isArray(info.worktrees) ? info.worktrees : [];
      if (!list.length) {
        listEl.appendChild(el('div', 'dir-empty', t('wt.empty')));
        return;
      }
      list.forEach((wtItem) => {
        const row = el('div', 'wt-row' + (wtItem.current ? ' current' : ''));
        const main = el('div', 'wt-main');
        const title = el('div', 'wt-name');
        title.appendChild(el('span', '', wtItem.name));
        title.appendChild(el('span', 'wt-branch', wtItem.branch || ''));
        if (wtItem.current) title.appendChild(el('span', 'wt-badge current', t('wt.current')));
        if (wtItem.dirty) title.appendChild(el('span', 'wt-badge dirty', t('wt.dirty')));
        main.appendChild(title);
        main.appendChild(el('div', 'wt-path', wtItem.path || ''));
        row.appendChild(main);
        const rowActs = el('div', 'wt-actions');
        const sw = el('button', 'secondary-button', t('wt.switch'));
        sw.type = 'button';
        sw.disabled = !!wtItem.current;
        sw.addEventListener('click', async () => {
          try {
            modal.close();
            await activateWorktree(wtItem.path);
            notify(t('wt.switched', { name: wtItem.name }), 'success');
          } catch (e) { notify(t('wt.failed', { msg: e.message || String(e) }), 'error'); }
        });
        const del = el('button', 'secondary-button danger', t('wt.delete'));
        del.type = 'button';
        del.addEventListener('click', async () => {
          const ok = await uiConfirm(t(wtItem.dirty ? 'wt.deleteDirtyConfirm' : 'wt.deleteConfirm', { name: wtItem.name }));
          if (!ok) return;
          try {
            const res = await api('/api/worktrees/remove', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ name: wtItem.name, force: !!wtItem.dirty }),
            });
            notify(t('wt.removed', { name: wtItem.name }), 'success');
            if (res.switched) { await refreshStatus(); state.sessions = await api('/api/sessions'); renderSessionList(); }
            await render();
          } catch (e) { notify(t('wt.failed', { msg: e.message || String(e) }), 'error'); }
        });
        rowActs.append(sw, del);
        row.appendChild(rowActs);
        listEl.appendChild(row);
      });
    } catch (e) {
      listEl.innerHTML = '';
      listEl.appendChild(el('div', 'dir-empty error', t('wt.loadFailed', { msg: e.message || String(e) })));
    }
  };
  const doCreate = async () => {
    const name = nameInput.value.trim();
    if (!name) { notify(t('wt.nameRequired'), 'info'); nameInput.focus(); return; }
    createBtn.disabled = true;
    try {
      const res = await api('/api/worktrees', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name }),
      });
      const wtName = res.worktree?.name || name;
      notify(t('wt.created', { name: wtName }), 'success');
      const target = res.worktree?.path;
      modal.close();
      if (target) {
        await activateWorktree(target);
        notify(t('wt.switched', { name: wtName }), 'success');
      }
    } catch (e) {
      createBtn.disabled = false;
      notify(t('wt.failed', { msg: e.message || String(e) }), 'error');
    }
  };
  createBtn.addEventListener('click', () => void doCreate());
  nameInput.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') { e.preventDefault(); void doCreate(); }
  });
  refreshBtn.addEventListener('click', () => void render());
  await render();
  nameInput.focus();
}

function showSessionActions(e, s) {
  closeSessionActions();
  const menu = el('div', 'ctx-menu');
  const ren = el('button', 'ctx-item', t('session.rename'));
  ren.type = 'button';
  ren.addEventListener('click', async () => {
    closeSessionActions();
    const title = await uiPrompt(t('session.titlePrompt'), s.title || '');
    if (title === null) return;
    const newTitle = title.trim();
    if (!newTitle) return;
    api(`/api/sessions/${s.id}/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: newTitle }),
    })
      .then(() => {
        s.title = newTitle;
        const live = state.sessions.find((x) => x.id === s.id);
        if (live) live.title = newTitle;
        if (state.session === s.id) $('#chat-title').textContent = newTitle;
        renderSessionList();
      })
      .catch((err) => notify(t('err.rename', { msg: err.message }), 'error'));
  });
  const del = el('button', 'ctx-item danger', t('session.delete'));
  del.type = 'button';
  del.addEventListener('click', async () => {
    closeSessionActions();
    if (!(await uiConfirm(t('session.deleteNamedConfirm', { name: s.title || s.id })))) return;
    api(`/api/sessions/${s.id}/delete`, { method: 'DELETE' })
      .then(() => {
        clearWaitersForSession(s.id);
        state.sessions = state.sessions.filter((x) => x.id !== s.id);
        if (state.session === s.id) {
          state.session = null;
          clearPendingMessages();
          clearMessages();
          renderWelcome();
          updateComposer();
          updateStatusText();
        }
        renderSessionList();
      })
      .catch((err) => notify(t('err.delete', { msg: err.message }), 'error'));
  });
  if (s.project === (state.status?.cwd || '')) {
    const forkB = el('button', 'ctx-item', t('session.fork'));
    forkB.type = 'button';
    forkB.addEventListener('click', () => { closeSessionActions(); openForkDialog(s); });
    const exp = el('button', 'ctx-item', t('session.export'));
    exp.type = 'button';
    exp.addEventListener('click', () => { closeSessionActions(); openExportDialog(s.id); });
    const rw = el('button', 'ctx-item', t('session.rewind'));
    rw.type = 'button';
    rw.addEventListener('click', () => { closeSessionActions(); openRewindModal(s.id); });
    menu.append(forkB, exp, rw);
  }
  const pin = el('button', 'ctx-item', s.pinned ? t('session.unpin') : t('session.pin'));
  pin.type = 'button';
  pin.addEventListener('click', () => {
    closeSessionActions();
    api(`/api/sessions/${s.id}/pin`, { method: 'POST' })
      .then((r) => {
        s.pinned = !!r.pinned;
        const live = state.sessions.find((x) => x.id === s.id);
        if (live) live.pinned = !!r.pinned;
        renderSessionList();
        notify(s.pinned ? t('session.pin') : t('session.unpin'), 'success');
      })
      .catch((err) => notify(err.message, 'error'));
  });
  const arc = el('button', 'ctx-item', s.archived ? t('session.unarchive') : t('session.archive'));
  arc.type = 'button';
  arc.addEventListener('click', () => {
    closeSessionActions();
    const action = s.archived ? 'unarchive' : 'archive';
    api(`/api/sessions/${s.id}/${action}`, { method: 'POST' })
      .then((r) => {
        s.archived = !!r.archived;
        const live = state.sessions.find((x) => x.id === s.id);
        if (live) live.archived = !!r.archived;
        renderSessionList();
        notify(r.archived ? t('session.archive') : t('session.unarchive'), 'success');
      })
      .catch((err) => notify(err.message, 'error'));
  });
  menu.append(pin, arc, ren, del);
  document.body.appendChild(menu);
  positionContextMenu(menu, e);
  // 延迟注册：避免本次 click 冒泡立即关闭
  setTimeout(() => {
    document.addEventListener('click', closeSessionActions, true);
    document.addEventListener('keydown', escSessionActions, true);
  }, 0);
}

function clearMessages() {
  if (currentAssistant?._paintTimer) {
    clearTimeout(currentAssistant._paintTimer);
    currentAssistant._paintTimer = null;
  }
  currentThinking = null;
  currentReplyArea = null;
  currentAssistant = null;
  lastAnswerBlock = null;
  currentTools.clear();
  state.blocks.clear();
  $('#messages').innerHTML = '';
  // 注意：不要在此清空 #interaction-stack 或 state.waiters——跨会话待处理的审批/提问卡片需保留，
  // 仅在解决、会话删除或 restorePending 对账时移除。
  state.turnTokens = { prompt: 0, completion: 0, cached: 0, costUsd: 0 };
  state.turnUsages = [];
  state.turnLlmMs = 0;
  state.turnGenMs = 0;
  state.turnFirstTokenSum = 0;
  state.turnFirstTokenCount = 0;
  state.inFlight = 0;
  updateDetails();
  updateScrollBottomBtn();
}

/** 清空当前会话的待发送队列（切换会话 / 新建 / 删除时调用，避免消息错发到别的会话） */
function clearPendingMessages() {
  state.messageQueue = [];
  state.inbox = [];
  state.steerText = null;
  state.delegateRuns.length = 0; // delegate 面板同属「当前会话运行中」的临时 UI
  const ql = $('#queue-list'); if (ql) { ql.classList.add('hidden'); ql.innerHTML = ''; }
  renderDelegatePanel();
  updateComposer();
}
/** 读取当前会话的服务端持久队列（断线/切换/刷新后恢复） */
async function refreshInbox(sid) {
  if (!sid) return;
  try {
    const d = await api(`/api/sessions/${sid}/inbox`);
    if (state.session !== sid) return;
    state.inbox = Array.isArray(d.items) ? d.items : [];
    renderQueueList();
    updateComposer();
    updateStatusText();
  } catch { /* ignore */ }
}

function renderWelcome() {
  setEmptyState($('#messages').children.length === 0);
}

function updateDetails() {
  const st = state.status || {};
  const eff = st.reasoningEffort;
  const label = $('#composer-model-label');
  // 结构：模型 · provider 组 · 思考级别（思考级别用独立 span 上档位色——与卡片 slider 档位配色一致）
  // 会话平均速率由 updatePillAvg() 写入 #composer-avg-rate（胶囊内模型名右侧）
  if (st.model) {
    const cur = (Array.isArray(st.models) ? st.models : []).find((m) => m && m.name === st.model);
    const provider = (cur && cur.provider) || '';
    label.textContent = '';
    const m = document.createElement('span');
    m.className = 'model-name';
    m.textContent = st.model;
    label.appendChild(m);
    if (provider) {
      const p = document.createElement('span');
      p.className = 'model-provider';
      p.textContent = `· ${provider}`;
      p.style.opacity = '.78'; // provider 组弱化显示，介于模型名与档位色之间
      label.appendChild(p);
    }
    if (eff) {
      const e = document.createElement('span');
      e.className = 'model-effort';
      e.textContent = `· ${eff}`;
      e.style.color = currentLevelColor(st) || '';
      e.style.fontWeight = '600';
      label.appendChild(e);
    }
  } else {
    label.textContent = '—';
  }
  $('#composer-mode').textContent = state.planMode ? t('composer.planMode') : t('composer.standardMode');
  updatePermissionPill();
  updateContextRing();
  updateComposerToggles();
}

/** DeepSeek 对等：输入区「深度思考 / 智能搜索」开关态（随 status 同步；无能力时隐藏） */
function updateComposerToggles() {
  const st = state.status || {};
  const think = $('#deep-think-toggle');
  if (think) {
    const efforts = Array.isArray(st.reasoningEffortOptions)
      ? st.reasoningEffortOptions.filter((x) => typeof x === 'string' && x && x !== 'none')
      : [];
    const active = !!(st.reasoningEffort && st.reasoningEffort !== 'none');
    const available = efforts.length > 0 || active;
    think.classList.toggle('hidden', !available);
    think.classList.toggle('active', active);
    think.setAttribute('aria-pressed', String(active));
    think.disabled = !available;
  }
  const search = $('#web-search-toggle');
  if (search) {
    const tools = Array.isArray(st.tools) ? st.tools : null;
    const available = !tools || tools.includes('web_search');
    const active = st.webSearch !== false;
    search.classList.toggle('hidden', !available);
    search.classList.toggle('active', active);
    search.setAttribute('aria-pressed', String(active));
  }
}

/** 更新模型胶囊内的会话平均速率（`· 167 tok/s`；无数据时隐藏） */
function updatePillAvg() {
  const tag = $('#composer-avg-rate');
  if (!tag) return;
  const s = state.session ? state.sessionStats.get(state.session) : null;
  const u = state.session ? state.sessionUsage.get(state.session) : null;
  const rate = (s && u) ? sessionAvgRate(s, u) : 0;
  if (rate > 0) {
    tag.textContent = `${state.liveStream && state.liveStream.liveGenMs >= MIN_RATE_SAMPLE_MS && validRateSample(state.liveStream.streamTokens, state.liveStream.liveGenMs) ? '~' : ''}${rate} tok/s`;
    tag.classList.remove('hidden');
    tag.title = t('composer.avgTitle');
  } else {
    tag.textContent = '';
    tag.classList.add('hidden');
  }
}
/** 更新输入区下方右侧的上下文用量（渐变进度条动画 + `18.3K/128K (19%)`；无用量时隐藏） */
function updateContextRing() {
  const tag = $('#composer-ctx');
  if (!tag) return;
  const u = state.session ? state.sessionUsage.get(state.session) : null;
  const lastPrompt = (u && u.lastPrompt) || 0;
  const limit = contextLimit() || 0;
  if (lastPrompt <= 0) {
    tag.classList.add('hidden');
    updateComposerMetaVisibility();
    return;
  }
  const pct = limit > 0 ? Math.min(100, Math.round((lastPrompt / limit) * 100)) : 0;
  const usage = limit > 0 ? `${fmtCompact(lastPrompt)}/${fmtCompact(limit)} (${pct}%)` : fmtCompact(lastPrompt);
  const fill = $('#composer-ctx-fill');
  const label = $('#composer-ctx-text');
  if (fill) fill.style.width = `${pct}%`;
  if (label) label.textContent = usage;
  let color = 'var(--blue, #3b82f6)';
  if (pct >= 90) color = 'var(--red, #ef4444)';
  else if (pct >= 70) color = 'var(--amber, #f59e0b)';
  tag.style.setProperty('--ctx-color', color);
  tag.classList.remove('hidden');
  tag.title = limit > 0
    ? t('composer.ctxTitle', { used: fmtCompact(lastPrompt), limit: fmtCompact(limit), pct })
    : t('composer.ctxTitleShort', { used: fmtCompact(lastPrompt) });
  updateComposerMetaVisibility();
}

/* 权限 pill（composer 底栏左侧）：label 文本 + 配色类 */
function updatePermissionPill() {
  const st = state.status || {};
  const perm = st.permission || 'safe';
  const map = { full: t('perm.full'), safe: t('perm.safe'), ask: t('perm.ask'), read: t('perm.read') };
  const pl = $('#perm-label');
  if (pl) pl.textContent = map[perm] || perm;
  const pill = $('#btn-permission');
  // 四档程度色类（read/ask/safe/full 都有独立配色；未知档回退基础样式）
  if (pill) pill.className = 'perm-pill' + (['read', 'ask', 'safe', 'full'].includes(perm) ? ` ${perm}` : '');
}

/* —— 权限 / 模型 pop 渲染 —— */
let composerPopoverFrame = 0, composerPopoverSpace = 0, composerPopoverBaseHeight = 0;
function scheduleComposerPopovers() {
  if (composerPopoverFrame) return;
  composerPopoverFrame = requestAnimationFrame(() => { composerPopoverFrame = 0; void positionComposerPopover(); });
}
async function positionComposerPopover() {
  const pop = ['#permission-pop', '#model-pop'].map(sel => $(sel)).find(n => n && !n.classList.contains('hidden'));
  const compact = desktopMode && document.body.classList.contains('omni-bot-compact');
  if (compact && pop && !composerPopoverBaseHeight) composerPopoverBaseHeight = innerHeight;
  const card = $('#composer-card').getBoundingClientRect();
  const borrowed = composerPopoverBaseHeight ? Math.max(0, innerHeight - composerPopoverBaseHeight) : 0;
  const space = compact && pop
    ? Math.min(420, Math.max(0, Math.ceil(Math.min(400, pop.scrollHeight + 2) + 16 - (card.top - borrowed))))
    : 0;
  if (space) document.body.classList.add('bot-popover-open');
  if (space !== composerPopoverSpace) {
    composerPopoverSpace = space;
    try { await desktop?.setBotPopoverHeight?.(space); }
    catch (error) { notify(error.message, 'error'); }
    // 原生 resize 的布局在下一帧生效，再按最终视口定位。
    scheduleComposerPopovers();
  }
  if (!space) {
    document.body.classList.remove('bot-popover-open');
    composerPopoverBaseHeight = 0;
  }
  const dismiss = $('#bot-hide');
  if (compact && space) {
    const hero = $('.hero-workspace').getBoundingClientRect(), shell = $('#bot-shell').getBoundingClientRect();
    dismiss.style.top = `${hero.top + hero.height / 2 - 14 - shell.top}px`;
  }
  else dismiss.style.removeProperty('top');
  if (!pop || pop.classList.contains('hidden')) return;
  const anchor = $(pop.id === 'model-pop' ? '#composer-model' : '#btn-permission');
  const box = anchor.getBoundingClientRect(), margin = 8, gap = 8;
  const above = Math.max(0, card.top - margin - gap), below = Math.max(0, innerHeight - card.bottom - margin - gap);
  pop.style.maxHeight = `${Math.min(400, Math.max(above, below))}px`;
  const bounds = pop.getBoundingClientRect(), up = above >= bounds.height || above >= below;
  const left = pop.id === 'model-pop' ? box.right - bounds.width : box.left;
  pop.style.left = `${Math.max(margin, Math.min(left, innerWidth - bounds.width - margin))}px`;
  pop.style.right = 'auto';
  pop.style.top = `${Math.max(margin, Math.min(up ? card.top - gap - bounds.height : card.bottom + gap, innerHeight - bounds.height - margin))}px`;
}
function initComposerPopovers() {
  for (const sel of ['#permission-pop', '#model-pop']) {
    const pop = $(sel);
    pop.classList.add('composer-popover'); document.body.append(pop);
    new MutationObserver(scheduleComposerPopovers).observe(pop, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true });
    new ResizeObserver(scheduleComposerPopovers).observe(pop);
  }
  new ResizeObserver(scheduleComposerPopovers).observe($('#composer-card'));
  window.addEventListener('resize', scheduleComposerPopovers);
  document.addEventListener('scroll', scheduleComposerPopovers, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) closeAllComposerPops(); });
}
function closeAllComposerPops() {
  ['#permission-pop', '#model-pop'].forEach((sel) => {
    const n = $(sel);
    if (n) n.classList.add('hidden');
  });
}
function togglePop(sel) {
  const n = $(sel);
  if (!n) return;
  const wasHidden = n.classList.contains('hidden');
  closeAllComposerPops();
  if (wasHidden) n.classList.remove('hidden');
}
/* 权限四档（放行程度升序，与输入区权限面板一致）：只读 < 请求批准 < 帮我批准 < 完全访问 */
const PERM_TIERS = ['read', 'ask', 'safe', 'full'];
function permMeta(v) {
  return {
    read: ['perm.read', 'perm.readDesc'],
    ask: ['perm.ask', 'perm.askDesc'],
    safe: ['perm.safe', 'perm.safeDesc'],
    full: ['perm.fullTitle', 'perm.fullDesc'],
  }[v] || ['perm.safe', 'perm.safeDesc'];
}
/** 权限档位行（输入区 pop 与设置 · 通用共用同一构造：图标 + 标题 + 描述 + 选中勾） */
function makePermItem(v, perm) {
  const [titleKey, descKey] = permMeta(v);
  const btn = el('button', `pp-item ${v}` + (perm === v ? ' active' : '')); // 档位类：弹层内四项按程度配色
  btn.type = 'button';
  const ic = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  ic.setAttribute('class', 'pp-icon');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', '#i-shield');
  ic.appendChild(u);
  btn.appendChild(ic);
  const main = el('div', 'pp-main');
  main.appendChild(el('div', 'pp-title', t(titleKey)));
  main.appendChild(el('div', 'pp-desc', t(descKey)));
  btn.appendChild(main);
  if (perm === v) {
    const ck = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    ck.setAttribute('class', 'pp-check');
    const cu = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    cu.setAttribute('href', '#i-check');
    ck.appendChild(cu);
    btn.appendChild(ck);
  }
  btn.addEventListener('click', () => {
    applySettings({ permission: v }).catch((err) => notify(t('err.settings', { msg: err.message }), 'error'));
    closeAllComposerPops();
  });
  return btn;
}
/** 设置 · 通用权限列表（与输入区权限面板同一份四档，点击即切换） */
function renderSettingsPermList() {
  const box = $('#set-perm-list');
  if (!box) return;
  const perm = (state.status && state.status.permission) || 'safe';
  box.innerHTML = '';
  PERM_TIERS.forEach((v) => box.appendChild(makePermItem(v, perm)));
}
function renderPermissionPop() {
  renderSettingsPermList(); // 设置页列表同源重绘（refreshStatus/语言切换/联动切换统一走这里）
  const st = state.status || {};
  const perm = st.permission || 'safe';
  const pop = $('#permission-pop');
  if (!pop) return;
  pop.innerHTML = '';
  const head = el('div', 'pp-head');
  head.appendChild(el('span', '', t('perm.head')));
  const more = el('a', '', t('perm.more'));
  more.href = 'javascript:void(0)';
  more.addEventListener('click', (e) => { e.preventDefault(); closeAllComposerPops(); openSettings(); });
  head.appendChild(more);
  pop.appendChild(head);
  const list = el('div', 'pp-list');
  PERM_TIERS.forEach((v) => list.appendChild(makePermItem(v, perm)));
  pop.appendChild(list);
}
/** 渲染回合底部统计信息（Build / 模型 / 耗时 / tok/s / Tokens 消耗明细） */
function renderTurnFooter(sessionId, data) {
  const usages = data.usages || [];
  const tokens = data.tokens;
  if (!usages.length && (!tokens || (tokens.prompt + tokens.completion === 0))) return null;

  let sumNew = 0, sumCached = 0, sumTotal = 0, sumCost = 0;
  for (const item of usages) {
    const cached = item.cached || 0;
    sumNew += Math.max(0, item.prompt - cached);
    sumCached += cached;
    sumTotal += (item.total || (item.prompt + item.completion));
    if (typeof item.costUsd === 'number' && item.costUsd > 0) sumCost += item.costUsd;
  }
  if (usages.length === 0 && tokens) {
    const cached = tokens.cached || 0;
    sumNew = Math.max(0, tokens.prompt - cached);
    sumCached = cached;
    sumTotal = tokens.prompt + tokens.completion;
    if (typeof tokens.costUsd === 'number' && tokens.costUsd > 0) sumCost = tokens.costUsd;
  }

  const fmtN = (n) => n.toLocaleString();
  const wrap = el('div', 'msg');
  const footer = el('div', 'turn-footer');

  const modelName = data.model || state.status?.model || 'Omni';
  const durMs = data.durMs || 0;
  const durStr = formatDuration(durMs);
  const genMs = data.genMs || 0;
  const compTok = data.completion || usages.reduce((acc, u) => acc + (u.completion || 0), 0);
  const sample = sumGeneration(usages, compTok, durMs);
  const rate = tokenRate(sample.tokens, sample.ms);
  const rateStr = rate > 0 ? ` · ${rate} tok/s` : '';
  const ftAvg = data.firstTokenAvg;
  const ftStr = (ftAvg != null && ftAvg > 0) ? t('turn.firstToken', { dur: fmtToolDur(ftAvg) }) : '';

  const metaDiv = el('div', 'turn-meta', `Build · ${modelName} · ${durStr}${ftStr}${rateStr}`);
  footer.appendChild(metaDiv);

  const tokensDiv = el('div', 'turn-tokens');
  const stepCount = Math.max(1, usages.length);
  // 成本段与 TUI footer 同口径（`$x.xxxx`，4 位小数；无估算或开关关闭时不显示）
  const costSeg = showCostOn() && sumCost > 0 ? ` · $${sumCost.toFixed(4)}` : '';
  const tokensSummary = `Tokens: ${stepCount} step${stepCount > 1 ? 's' : ''} · ${fmtN(sumNew)} new · ${fmtN(sumCached)} cached · ${fmtN(sumTotal)} total${costSeg}`;
  const tokensHead = el('div', 'turn-tokens-head');
  const tokensTable = el('div', 'turn-tokens-table');
  const paintTokensHead = (collapsed) => {
    tokensHead.textContent = `${collapsed ? '+' : '-'} ${tokensSummary}`;
    tokensHead.classList.toggle('collapsed', collapsed);
  };

  const headerRow = el('div', 'token-row header');
  headerRow.innerHTML = `<span class="col-step">Step</span><span class="col-new">New</span><span class="col-cached">Cached</span><span class="col-total">Total</span>`;
  tokensTable.appendChild(headerRow);

  const stepList = usages.length > 0 ? usages : [{ prompt: tokens?.prompt || sumNew, completion: tokens?.completion || 0, cached: sumCached, total: sumTotal }];
  for (let i = 0; i < stepList.length; i++) {
    const item = stepList[i];
    const stepName = i === stepList.length - 1 ? 'stop' : 'tool-call';
    const cached = item.cached || 0;
    const newTok = Math.max(0, item.prompt - cached);
    const tot = item.total || (item.prompt + item.completion);
    const row = el('div', 'token-row');
    row.innerHTML = `<span class="col-step">${stepName}</span><span class="col-new">${fmtN(newTok)}</span><span class="col-cached">${fmtN(cached)}</span><span class="col-total">${fmtN(tot)}</span>`;
    tokensTable.appendChild(row);
  }
  // 单价明细（loop onUsage 附带 prices/priceSource；开关关闭或无则不显示）
  const priced = [...usages].reverse().find((u) => u.prices);
  if (showCostOn() && priced && priced.prices) {
    const srcKey = { config: 'Config', env: 'Env', snapshot: 'Snapshot', default: 'Default' }[priced.priceSource];
    const srcLabel = srcKey ? t('turn.priceSrc' + srcKey, {}) : (priced.priceSource || '');
    const priceRow = el('div', 'token-row price');
    priceRow.textContent = t('turn.priceDetail', {
      input: priced.prices.input,
      output: priced.prices.output,
      cache: priced.prices.cacheRead,
      source: srcLabel || priced.priceSource || '',
    });
    tokensTable.appendChild(priceRow);
  }

  tokensHead.addEventListener('click', () => {
    const collapsed = tokensTable.classList.toggle('hidden');
    paintTokensHead(collapsed);
  });

  // 默认收起：明细需手动点开（收起 `+` / 展开 `-`，对齐 thinking 块规范）
  tokensTable.classList.add('hidden');
  paintTokensHead(true);

  tokensDiv.appendChild(tokensHead);
  tokensDiv.appendChild(tokensTable);
  footer.appendChild(tokensDiv);
  wrap.appendChild(footer);
  msgList().appendChild(wrap);
  return wrap;
}

/** 从历史消息渲染会话内容（用户/思考/工具卡片/回答/回合统计）——selectSession 与
 *  运行中刷新后的 run.end 回填共用；不清会话状态、不动待发送队列。
 * 长会话分页：只渲染最近 historyLimit 条（起点对齐到 user 轮），顶部挂“加载更多”。 */
const HISTORY_LIMIT_DEFAULT = 60;
const HISTORY_LIMIT_STEP = 60;
async function renderSessionHistory(id, opts = {}) {
  try {
    if (!(opts.refresh && state.historyCache && state.historyCache.id === id)) {
      const data = await api(`/api/sessions/${id}/messages`);
      if (state.session !== id) return;
      state.historyCache = { id, data };
      if (!opts.keepLimit) state.historyLimit = HISTORY_LIMIT_DEFAULT;
    }
    if (state.session !== id) return;
    paintHistoryFromCache(id, opts.keepPosition === true);
    // 切换到正在运行的会话：预建 thinking 块，后续 SSE 事件实时流入
    if (state.runningSessions.has(id)) {
      if (currentThinking) { currentThinking.finish(); currentThinking = null; }
      currentReplyArea = null;
      currentThinking = startLiveThinking(id);
      if (!opts.keepPosition) scrollBottom();
    }
  } catch (e) {
    console.error(e);
  }
}

/** 按缓存绘制（不清会话状态；keepPosition=true 时保持滚动位置，用于“加载更多”） */
function paintHistoryFromCache(id, keepPosition = false) {
  const cache = state.historyCache;
  if (!cache || cache.id !== id) return;
  const data = cache.data;
  const s = state.sessions.find((x) => x.id === id);
  $('#chat-title').textContent = s?.title || (data.meta?.title) || t('session.title');
  // 会话级累计按完整历史重建（底部状态行 = 全会话平均，不只是本页渲染部分）
  rebuildSessionStats(id, data.messages);
  updateComposerMeta();
  clearMessages();

  const msgs = data.messages;
  const limit = state.historyLimit || HISTORY_LIMIT_DEFAULT;
  let start = Math.max(0, msgs.length - limit);
  while (start > 0 && msgs[start].role !== 'user') start--; // 切片起点对齐到整轮
  const prevSuppress = _suppressScroll;
  _suppressScroll = true;
  try {
    if (start > 0) {
      const hidden = msgs.slice(0, start);
      const turns = hidden.filter((m) => m.role === 'user').length;
      const more = el('button', 'history-more', t('history.more', { n: start, t: turns }));
      more.type = 'button';
      more.addEventListener('click', () => {
        state.historyLimit = (state.historyLimit || HISTORY_LIMIT_DEFAULT) + HISTORY_LIMIT_STEP;
        if (!state.historyCache || state.historyCache.id !== id) {
          renderSessionHistory(id, { keepLimit: true, keepPosition: true }).catch(() => {});
          return;
        }
        const sb = _scrollBody();
        const h0 = sb ? sb.scrollHeight : 0;
        const t0 = sb ? sb.scrollTop : 0;
        state.autoFollow = false;
        cancelProgrammaticScroll();
        paintHistoryFromCache(id, true);
        // 上方追加内容：按高度差补偿滚动，视口保持不动
        if (sb) sb.scrollTop = t0 + (sb.scrollHeight - h0);
        updateScrollBottomBtn();
      });
      msgList().appendChild(more);
    }

    let currentTurnUsages = [];
    let currentTurnModel = null;
    let currentTurnDurMs = 0;
    let currentTurnGenMs = 0;
    let currentTurnFirstTokenSum = 0;
    let currentTurnFirstTokenCount = 0;

    const flushTurnFooter = () => {
      if (currentTurnUsages.length > 0) {
        renderTurnFooter(id, {
          usages: currentTurnUsages,
          model: currentTurnModel,
          durMs: currentTurnDurMs,
          genMs: currentTurnGenMs,
          firstTokenAvg: currentTurnFirstTokenCount > 0 ? currentTurnFirstTokenSum / currentTurnFirstTokenCount : null,
        });
        currentTurnUsages = [];
        currentTurnModel = null;
        currentTurnDurMs = 0;
        currentTurnGenMs = 0;
        currentTurnFirstTokenSum = 0;
        currentTurnFirstTokenCount = 0;
      }
    };

    const view = msgs.slice(start);
    let messageIndex = start - 1;
    view.forEach((m) => {
      messageIndex++;
      const txt = typeof m.content === 'string' ? m.content : '';
      if (m.role === 'user') {
        flushTurnFooter(); // 遇到新一轮用户消息：先结算并渲染上一轮的 turn-footer
        // 数组 content（图片/文本附件）：解析为附件 chips + 正文（历史恢复最小渲染）
        const parsed = parseUserContent(m.content);
        userBlock(id, parsed.text, parsed.attachments, { noScroll: true, messageIndex, branch: m._branch });
      } else if (m.role === 'assistant') {
        if (m.usage) currentTurnUsages.push({ ...m.usage, generation: requestGeneration(m.usage, m.durMs || 0) });
        if (m.model) currentTurnModel = m.model;
        if (typeof m.durMs === 'number') currentTurnDurMs += m.durMs;
        if (typeof m.genMs === 'number') currentTurnGenMs += m.genMs;
        if (typeof m.firstTokenMs === 'number' && m.firstTokenMs > 0) {
          currentTurnFirstTokenSum += m.firstTokenMs;
          currentTurnFirstTokenCount++;
        }

        // 先恢复 thinking（reasoning + reasoningMs 已持久化，恢复耗时），再恢复工具卡片，
        // 最后正文——与实时 SSE 渲染顺序一致（user → thinking → tool → answer）。
        // DeepSeek ReplyArea 对等：思考 + 搜索/探索工具收进同一 .reply-area 时间线，
        // 标题显示「已思考（用时 N 秒）」；仅搜索没有思考时隐藏标题。
        let area = null;
        let areaHasThinking = false;
        if (m.reasoning) {
          area = replyTimelineArea(id, { hasResponse: true });
          areaHasThinking = true;
          area.register({
            type: 'thinking',
            elapsedSeconds: typeof m.reasoningMs === 'number' && m.reasoningMs > 0 ? m.reasoningMs / 1000 : undefined,
          });
          renderHistoryThinking(id, m.reasoning, m.reasoningMs, area.stepsEl);
        }
        if (m.tool_calls) {
          for (const tc of m.tool_calls) {
            // 找到对应的 tool result 消息（只在本页视图内找；被截掉的结果显示无输出）
            const idx = view.indexOf(m);
            const toolMsg = view.slice(idx + 1).find(
              (mm) => mm.role === 'tool' && mm.tool_call_id === tc.id
            );
            const toolTxt = typeof toolMsg?.content === 'string' ? toolMsg.content : '';
            const toolName = tc.function?.name || 'tool';
            if (TIMELINE_TOOL_NAMES.has(toolName)) {
              if (!area) area = replyTimelineArea(id, { hasResponse: true });
              renderHistoryTool(id, toolName, tc.function?.arguments || '', toolTxt, tc.id, { parent: area.stepsEl, area });
            } else {
              if (area && !areaHasThinking) { area.hideTitle = true; area.updateTitle(); }
              area = null;
              areaHasThinking = false;
              renderHistoryTool(id, toolName, tc.function?.arguments || '', toolTxt, tc.id);
            }
          }
        }
        // DeepSeek 服务端工具块回放（assistant.serverTools：搜索/深搜/图搜/打开网页/查找/阅读链接）
        const msgCitations = Array.isArray(m.citations) ? m.citations : [];
        const hasServerToolBlocks = Array.isArray(m.serverTools) && m.serverTools.length > 0;
        if ((hasServerToolBlocks || msgCitations.length > 0) && (window.OmniTimeline?.serverToolsToHistory || msgCitations.length > 0)) {
          const serverItems = hasServerToolBlocks && window.OmniTimeline?.serverToolsToHistory
            ? window.OmniTimeline.serverToolsToHistory(m.serverTools)
            : [];
          if (serverItems.length || msgCitations.length) {
            if (!area) area = replyTimelineArea(id, { hasResponse: true });
            // DeepSeek SourceRegistry prepass：先按 server_tool_use 配对登记服务端来源，再按 citation 顺序追加引用 URL
            if (window.OmniTimeline.collectServerCitationSources) {
              const preSources = window.OmniTimeline.collectServerCitationSources(hasServerToolBlocks ? m.serverTools : [], msgCitations);
              if (preSources.length) area.registerSources?.(preSources);
            }
            for (const item of serverItems) {
              renderHistoryTool(id, item.name, item.argsJson, item.output, item.id, { parent: area.stepsEl, area, server: item });
            }
          }
        }
        if (area && !areaHasThinking) { area.hideTitle = true; area.updateTitle(); }
        if (txt) {
          const b = assistantBlock(id, { messageIndex, branch: m._branch, sources: area?.sources || [] });
          b._text = txt;
          b._streaming = false;
          b.paint();
          b.showActions(); // DeepSeek 对等：历史每条回答都可复制/重新生成
          // 仅最后一条、有正文且不含工具调用的回答提供「继续生成」（与 chat-demo canContinueReply 对齐）
          if (messageIndex === msgs.length - 1 && !m.tool_calls) b.enableContinue();
        }
      }
      // tool 消息已在 assistant 的 tool_calls 分支处理，跳过
    });
    flushTurnFooter(); // 历史最后一条消息后：结算并渲染最后一轮的 turn-footer
    revealLastAnswer(); // 历史已加载完：仅最后一个回答带 拷贝/重新处理
    renderWelcome();
  } finally {
    _suppressScroll = prevSuppress;
  }
  if (!keepPosition) {
    state.autoFollow = true; // 切换/恢复会话：回到底部跟随模式
    scrollBottom(true);
  } else {
    updateScrollBottomBtn();
  }
}

async function selectSession(id, silent) {
  closeAllComposerPops();
  const target = state.sessions.find((s) => s.id === id);
  if (workspacePrefix && target?.project && state.status?.cwd && target.project !== state.status.cwd) {
    await switchWorkspace(target.project, id); return;
  }
  state.session = id;
  markSessionNotificationsRead(id);
  void desktop?.setSession?.(id);
  petWidget?.setSession(id);
  clearPendingMessages(); // 待发送消息属于上一个会话，切换后清空避免错发
  clearMessages();
  updateWaiterHeaders();
  renderSessionList();
  // 若选中的会话正在运行（刷新/切回时）：记录「中途恢复」标记——run.end 后从
  // 完整历史重渲染，补齐刷新前已发出但尚未落盘的 thinking/tool 块
  state._restoredMidRun = state.runningSessions.has(id);
  await renderSessionHistory(id);
  if (state.session !== id) return;
  void refreshInbox(id);
  refreshStatus().catch(() => {});
  updateDetails();
  updateComposer();
  updateStatusText();
  $('#app').classList.remove('sidebar-open');
}

/** 新会话：仅进入草稿态（不落盘）——首条消息发出时才真正创建会话文件，
 *  避免反复点「新会话」/ Cmd+K 在磁盘上积累大量空会话 */
async function newSession(cwdArg) {
  closeAllComposerPops();
  state.session = null;
  state.draftCwd = typeof cwdArg === 'string' && cwdArg
    ? cwdArg
    : (state.status?.cwd || null);
  void desktop?.setSession?.(null);
  petWidget?.setSession(null);
  state.historyCache = null; // 草稿态无历史：旧缓存作废，避免“加载更多”串会话
  clearPendingMessages();
  state.inbox = [];
  clearMessages();
  updateWaiterHeaders();
  $('#chat-title').textContent = t('session.new');
  const cwd = state.draftCwd || state.status?.cwd;
  if (cwd) $('#hero-workspace-name').textContent = cwd.split('/').filter(Boolean).pop() || t('ws.current');
  renderSessionList();
  renderWelcome();
  updateComposer();
  updateStatusText();
  $('#app').classList.remove('sidebar-open');
}

/* ---------------- 服务器状态 / 设置 ---------------- */
let statusTimer = null;

function sessionRunning() {
  // 本地刚启动的会话（status 广播覆盖前）也算运行中——否则 doSend 后立刻收到
  // 空 runningSessions 的 status 事件会把圆环/取消态误切回空闲
  return !!(state.session && (state.runningSessions.has(state.session) || state._localRunning.has(state.session)));
}
function anyRunning() {
  return state.runningSessions.size > 0;
}
function updateStatusText() {
  // 对话页标题右侧状态提示已移除——连接状态统一由左侧栏版本号右侧的 top-status-dot 表达
  const topDot = $('#top-status-dot');
  if (topDot) {
    topDot.classList.toggle('ready', !!state.status);
    topDot.classList.remove('error');
  }
}

/* ---------------- 主题（设置 → 主题 tab：亮色/暗色/跟随系统 + 命名主题目录，与 TUI 共享） ---------------- */
const THEME_KEY = 'omni-web-theme';
const THEME_NAME_KEY = 'omni-web-theme-name';
const THEME_CSS_VARS = ['--bg', '--sidebar', '--surface', '--surface-muted', '--text', '--text-secondary', '--text-tertiary', '--text-caption', '--line', '--line-2', '--blue', '--blue-fill', '--blue-hover'];
const THEME_OPTIONS = [
  { v: 'light', key: 'settings.themeLight' },
  { v: 'dark', key: 'settings.themeDark' },
  { v: 'system', key: 'settings.themeSystem' },
];
function getStoredTheme() {
  try { return localStorage.getItem(THEME_KEY); } catch { return null; }
}
function storeTheme(t) {
  try { localStorage.setItem(THEME_KEY, t); } catch { /* 隐私模式等场景忽略 */ }
}
function getStoredThemeName() {
  try { return localStorage.getItem(THEME_NAME_KEY); } catch { return null; }
}
function storeThemeName(n) {
  try { localStorage.setItem(THEME_NAME_KEY, n); } catch { /* ignore */ }
}
function currentDark(theme) {
  if (theme === 'dark') return true;
  if (theme === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}
function activeThemeMode() {
  return getStoredTheme() || state.status?.webTheme || 'system';
}
/** 命名主题色板 → CSS 变量（OpenCode 主题系统 Web 对等；opencode 清空覆盖回默认样式） */
function applyThemePalette(mode, name) {
  const root = document.documentElement;
  for (const v of THEME_CSS_VARS) root.style.removeProperty(v);
  const def = (state.themes || []).find((d) => d.name === name);
  if (!def || name === 'opencode') {
    root.removeAttribute('data-theme-name');
    return null;
  }
  root.setAttribute('data-theme-name', name);
  const dark = currentDark(mode);
  const p = (dark ? def.dark : def.light) || def.dark || def.light;
  if (!p) return null;
  const set = (k, v) => { if (typeof v === 'string' && v) root.style.setProperty(k, v); };
  set('--bg', p.bg);
  set('--sidebar', p.panel || p.bg);
  set('--surface', p.surface || p.panel || p.bg);
  set('--surface-muted', p.surfaceMuted || p.panel);
  set('--text', p.text);
  set('--text-secondary', p.textMuted || p.text);
  set('--text-tertiary', p.textDim || p.textMuted);
  set('--text-caption', p.textDim || p.textMuted);
  set('--line', p.border);
  set('--line-2', p.borderSubtle || p.border);
  set('--blue', p.primary);
  set('--blue-fill', p.primary);
  set('--blue-hover', p.primary);
  return p;
}
/** 应用主题：<html> 加 theme-light/theme-dark 类（无类 = 跟随系统）+ data-theme-name 与命名色板变量；
 *  同步 theme-color meta（浏览器地址栏/标题栏）与设置面板选项/主题列表高亮。 */
function applyTheme(theme, themeName) {
  const t = theme && THEME_OPTIONS.some((o) => o.v === theme) ? theme : (getStoredTheme() || 'system');
  const name = themeName || state.themeName || getStoredThemeName() || 'opencode';
  const root = document.documentElement;
  root.classList.toggle('theme-light', t === 'light');
  root.classList.toggle('theme-dark', t === 'dark');
  const palette = applyThemePalette(t, name);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', palette?.bg || (currentDark(t) ? '#0f1115' : '#ffffff'));
  renderThemeOptions(t);
  renderThemeList();
  return t;
}
function renderThemeOptions(cur) {
  const box = $('#theme-options');
  if (!box) return;
  box.innerHTML = '';
  THEME_OPTIONS.forEach((o) => {
    const b = el('button', 'seg-btn' + (o.v === cur ? ' active' : ''), t(o.key));
    b.type = 'button';
    b.addEventListener('click', () => {
      if (o.v === cur) return;
      const prev = cur;
      applyTheme(o.v, state.themeName);
      storeTheme(o.v);
      // 后端持久化（配置文件 webTheme 字段，重启 web 仍生效）+ 广播 status
      api('/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ webTheme: o.v }),
      }).catch((err) => {
        applyTheme(prev, state.themeName);
        storeTheme(prev);
        notify(t('err.settings', { msg: err.message }), 'error');
      });
    });
    box.appendChild(b);
  });
}
function filteredThemes() {
  const q = String(state.themeListQuery || '').trim().toLowerCase();
  const list = Array.isArray(state.themes) ? state.themes : [];
  if (!q) return list;
  return list.filter((d) => `${d.name} ${d.label || ''}`.toLowerCase().includes(q));
}
function previewThemeIndex(idx) {
  const list = filteredThemes();
  if (!list.length) { state.themePreviewIndex = -1; renderThemeList(); return; }
  state.themePreviewIndex = ((idx % list.length) + list.length) % list.length;
  const def = list[state.themePreviewIndex];
  if (def) applyTheme(activeThemeMode(), def.name);
  renderThemeList();
}
function renderThemeList() {
  const box = $('#theme-list');
  if (!box) return;
  const list = filteredThemes();
  box.innerHTML = '';
  if (!list.length) {
    box.appendChild(el('div', 'dir-empty', t('model.none') === '当前无可用模型' ? '无匹配主题' : 'No matching themes'));
    return;
  }
  list.forEach((def, idx) => {
    const dark = currentDark(activeThemeMode());
    const pal = (dark ? def.dark : def.light) || def.dark || def.light || {};
    const row = el('button', 'theme-item' + (def.name === state.themeName ? ' active' : '') + (idx === state.themePreviewIndex ? ' preview' : ''));
    row.type = 'button';
    row.dataset.theme = def.name;
    row.setAttribute('aria-pressed', def.name === state.themeName ? 'true' : 'false');
    const sw = el('span', 'theme-swatch');
    sw.style.background = `linear-gradient(135deg, ${pal.bg || '#888'} 50%, ${pal.primary || '#4176e6'} 50%)`;
    row.appendChild(sw);
    row.appendChild(el('span', 'theme-label', def.name === (def.label || def.name) ? def.name : `${def.name} · ${def.label}`));
    if (def.source && def.source !== 'builtin') {
      row.appendChild(el('span', 'theme-meta', def.source === 'project' ? t('theme.project') : t('theme.custom')));
    }
    row.addEventListener('mouseenter', () => { previewThemeIndex(idx); });
    row.addEventListener('focus', () => { previewThemeIndex(idx); });
    row.addEventListener('click', () => { void commitThemeName(def.name); });
    box.appendChild(row);
  });
}
async function commitThemeName(name) {
  const prev = state.themeName;
  applyTheme(activeThemeMode(), name);
  storeThemeName(name);
  state.themeName = name;
  if (state.status) state.status.themeName = name;
  state.themePreviewIndex = -1;
  renderThemeList();
  try {
    await api('/api/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ themeName: name }),
    });
  } catch (err) {
    applyTheme(activeThemeMode(), prev);
    storeThemeName(prev);
    state.themeName = prev;
    renderThemeList();
    notify(t('err.settings', { msg: err.message }), 'error');
  }
}
async function loadThemes() {
  try {
    const d = await api('/api/themes');
    if (Array.isArray(d.themes)) state.themes = d.themes;
  } catch { /* 旧服务端/探针无 /api/themes 时保留空目录（仍可切换模式） */ }
  applyTheme(activeThemeMode(), state.themeName || getStoredThemeName() || 'opencode');
}
(function initThemePicker() {
  const search = $('#theme-search');
  if (!search) return;
  search.addEventListener('input', () => {
    state.themeListQuery = search.value;
    const list = filteredThemes();
    if (state.themeListQuery.trim() && list.length) previewThemeIndex(0);
    else { state.themePreviewIndex = -1; applyTheme(activeThemeMode(), state.themeName); renderThemeList(); }
  });
  search.addEventListener('keydown', (e) => {
    const list = filteredThemes();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation();
      if (!list.length) return;
      const base = state.themePreviewIndex < 0 ? (e.key === 'ArrowDown' ? 0 : list.length - 1) : state.themePreviewIndex + (e.key === 'ArrowDown' ? 1 : -1);
      previewThemeIndex(base);
    } else if (e.key === 'Enter') {
      e.preventDefault(); e.stopPropagation();
      const def = list[state.themePreviewIndex >= 0 ? state.themePreviewIndex : 0];
      if (def) void commitThemeName(def.name);
    } else if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      search.value = '';
      state.themeListQuery = '';
      state.themePreviewIndex = -1;
      applyTheme(activeThemeMode(), state.themeName);
      renderThemeList();
    }
  });
})();
// 跟随系统时监听 OS 深浅色变化，刷新浏览器标题栏颜色与命名主题色板
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  const t = getStoredTheme() || 'system';
  if (t === 'system') applyTheme('system', state.themeName);
});

function refreshStatus(globalOnly = false) {
  const q = !globalOnly && state.session ? `?sessionId=${encodeURIComponent(state.session)}` : '';
  return api('/api/status' + q).then((s) => {
    state.status = s;
    syncRunningSessions(s);
    state.planMode = !!s.planMode;
    $('#ver').textContent = `v${s.version}`;
    const topDot = $('#top-status-dot');
    if (topDot) topDot.title = s.cwd || '';
    $('#about-version').textContent = `v${s.version}`;
    renderAboutTools(s.tools);
    $('#about-server').textContent = location.origin;
    $('#plan-mode').checked = state.planMode;
    const sp = $('#set-plan');
    if (sp) sp.checked = state.planMode;
    const sar = $('#set-auto-review');
    if (sar) sar.checked = !!s.autoReview;
    // 成本展示开关（默认开；关则状态行/回合统计隐藏价格，用量照常累计）
    const scost = $('#set-show-cost');
    if (scost) scost.checked = s.showCost !== false;
    updateSystemNotifyCheckbox();
    const sc = $('#set-concurrency');
    if (sc) sc.value = String(s.concurrency || 3);
    updateConcurrencySlider(s.concurrency || 3); // 并发滑条填充/刻度/读数同步
    fillModelConfigForm(s);
    const nextLang = s.language === 'en' ? 'en' : 'zh';
    if (!state._langInitialized || nextLang !== state.language) applyLanguage(nextLang);
    // 主题：后端配置优先（覆盖本地缓存），并同步本地缓存；命名主题与 TUI 共享 config.theme.name
    const themeName = (typeof s.themeName === 'string' && s.themeName) || state.themeName || getStoredThemeName() || 'opencode';
    state.themeName = themeName;
    storeThemeName(themeName);
    const theme = applyTheme(s.webTheme || 'system', themeName);
    storeTheme(theme);
    if (!state.themes || state.themes.length === 0) void loadThemes();
    const workspaceName = s.cwd ? s.cwd.split('/').filter(Boolean).pop() || t('ws.current') : t('ws.current');
    $('#hero-workspace-name').textContent = workspaceName;
    updateDetails();
    updateComposer();
    updateStatusText();
    updateComposerMeta();
  });
}

function updateComposer() {
  const send = $('#btn-send');
  const note = $('#composer-note');
  const curRun = sessionRunning();
  // 发送/停止合一：空闲 ↑ 发送；运行中 = 七彩圆环（转速随 token 速率）+ 中央 ■ 停止图标
  const use = send.querySelector('use');
  if (use) use.setAttribute('href', curRun ? '#i-square' : '#i-arrow-up');
  const ring = $('#send-ring');
  if (ring) {
    ring.classList.toggle('hidden', !curRun);
    if (curRun) startRunRing();
    else stopRunRing();
  }
  const sendSvg = send.querySelector('svg');
  if (sendSvg) sendSvg.classList.remove('hidden');
  const sendLabel = curRun ? t('composer.stop') : t('composer.send');
  send.title = sendLabel;
  send.setAttribute('aria-label', sendLabel);
  send.classList.toggle('cancel', curRun);
  send.classList.remove('paused');
  send.disabled = false; // 运行中也保持可点（= 停止按钮）
  // 运行提示已移至输入框 placeholder（updateInputPlaceholder）；composer-note 只保留
  // 排队中/新会话/空态提示
  updateInputPlaceholder();
  if (curRun) {
    note.textContent = '';
  } else if (state.messageQueue.length + (state.steerText ? 1 : 0)) note.textContent = t('composer.queued', { n: state.messageQueue.length + (state.steerText ? 1 : 0) });
  else if (!state.session) note.textContent = t('composer.newChat');
  else note.textContent = '';
  // 渲染队列列表（steer + queue 合计 0 时隐藏）
  if (!state.messageQueue.length && !state.steerText) {
    const ql = $('#queue-list'); if (ql) ql.classList.add('hidden');
  } else renderQueueList();
  renderDelegatePanel(); // 运行中 delegate 面板（空时自隐藏）——会话切换/发送/结束即刷新
  updateComposerMeta(); // 输入区下方元信息行（会话切换/发送/结束即刷新）
}

/* ---- 运行中发送按钮：七彩圆环（首尾追逐）· 默认转速 + 随 token 速率加快 ----
 * 转速映射：每 400ms 统计窗口内收到的 thinking/answer chunk 字符数 →
 * 字符速率（chars/s）→ 单圈时长（越快的 token 速率 → 圈速越快，最快 RING_MIN_DUR）。
 * 无 token 流（思考停顿 / 工具执行）时自然衰减回默认速率。 */
const RING_DEFAULT_DUR = 1.4; // 秒/圈（默认速率）
const RING_MIN_DUR = 0.3;     // token 极快时的最快圈速
let _ringTimer = null;
let _ringChars = 0;
function _ringTick() {
  const ring = $('#send-ring');
  if (!ring || ring.classList.contains('hidden')) { _ringChars = 0; return; }
  const rate = _ringChars / 0.4; // chars/s（400ms 窗口）
  const dur = Math.max(RING_MIN_DUR, RING_DEFAULT_DUR / (1 + rate / 60));
  ring.style.animationDuration = `${dur.toFixed(2)}s`;
  _ringChars = 0; // 窗口重置
}
function startRunRing() {
  if (_ringTimer) return;
  _ringChars = 0;
  _ringTimer = setInterval(_ringTick, 400);
  _ringTick();
}
function stopRunRing() {
  if (_ringTimer) { clearInterval(_ringTimer); _ringTimer = null; }
  const ring = $('#send-ring');
  if (ring) ring.style.animationDuration = '';
}
/** 流式 chunk 到达时累计字符数（answer.chunk / thinking.chunk 事件调用） */
function noteTokenChunk(len) {
  _ringChars += len || 1;
}

/* ---- 输入区元信息行（左文件夹/loading · 中均值/输入输出/缓存 · 右上下文用量）----
 * 每会话独立累计（sessionStats/sessionUsage Map，SSE 事件驱动 + 历史重建）。 */
function sessionAvgRate(s, u) {
  const live = (state.liveStream && state.liveStream.sessionId === state.session) ? state.liveStream : null;
  const validLive = live && live.liveGenMs >= MIN_RATE_SAMPLE_MS && validRateSample(live.streamTokens, live.liveGenMs) ? live : null;
  return tokenRate((s.rateTokens || 0) + (validLive?.streamTokens || 0), (s.rateMs || 0) + (validLive?.liveGenMs || 0));
}
/** 当前模型 context 上限（/context 手动覆盖优先 → status.contextLimit；回退模型 limit.context；未知返回 0）——输入框模型胶囊内 context 环用 */
function contextLimit() {
  const st = state.status;
  if (!st) return 0;
  if (typeof st.contextLimit === 'number' && st.contextLimit > 0) return st.contextLimit;
  if (!Array.isArray(st.models)) return 0;
  const cur = st.models.find((m) => m.name === st.model);
  return (cur && cur.limit && cur.limit.context) || 0;
}
function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  if (s >= 60) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
  return `${s}s`;
}
function fmtToolDur(ms) { return ms >= 60000 ? fmtDur(ms) : `${(ms / 1000).toFixed(1)}s`; }
function fmtCompact(n) {
  if (n >= 1000000) return `${(n / 1000000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;
  return String(Math.round(n));
}
function statsOf(sid) {
  if (!state.sessionStats.has(sid)) {
    state.sessionStats.set(sid, { turns: 0, steps: 0, llmMs: 0, toolsMs: 0, genMs: 0, cached: 0, ftSum: 0, ftCount: 0 });
  }
  return state.sessionStats.get(sid);
}
function usageOf(sid) {
  if (!state.sessionUsage.has(sid)) {
    state.sessionUsage.set(sid, { prompt: 0, completion: 0, total: 0, cached: 0, lastPrompt: 0, costUsd: 0 });
  }
  return state.sessionUsage.get(sid);
}
/* 从历史消息重建会话级累计（切会话/刷新恢复时调用）：
 * 输入/输出/缓存/llmMs/genMs/轮数/步数按 assistant 消息持久化的 usage/durMs/genMs/tool_calls 求和；
 * 首 token（firstTokenSum/Count）、瞬时 lastTps、工具耗时 toolsMs 无持久化，保持本页事件值不动
 * （首 token 等下一轮新消息到达再展示）。先重置再累加，避免与 SSE 事件重复计数；
 * run.end 后回填历史（含刚结束的一轮）同样走这里，结果与事件累计一致。 */
function rebuildSessionStats(id, messages) {
  const s = statsOf(id);
  const u = usageOf(id);
  s.rateTokens = 0; s.rateMs = 0; s.turns = 0; s.steps = 0; s.llmMs = 0; s.genMs = 0; s.cached = 0; s.ftSum = 0; s.ftCount = 0;
  u.prompt = 0; u.completion = 0; u.total = 0; u.cached = 0; u.lastPrompt = 0; u.costUsd = 0;
  for (const m of messages || []) {
    if (m.role === 'user') { s.turns += 1; continue; }
    if (m.role !== 'assistant') continue;
    const um = m.usage;
    if (um) {
      u.prompt += um.prompt || 0;
      u.completion += um.completion || 0;
      u.total += um.total || ((um.prompt || 0) + (um.completion || 0));
      u.cached += um.cached || 0;
      s.cached += um.cached || 0;
      // 会话累计成本（只读；当前落盘 usage 尚无该字段时保持 0 即隐藏）
      if (typeof um.costUsd === 'number' && um.costUsd > 0) u.costUsd += um.costUsd;
      u.lastPrompt = um.prompt || 0;
      const sample = requestGeneration(um, m.durMs || 0);
      if (validRateSample(sample.tokens, sample.ms)) { s.rateTokens += sample.tokens; s.rateMs += sample.ms; }
    }
    if (typeof m.durMs === 'number') s.llmMs += m.durMs;
    if (typeof m.genMs === 'number') s.genMs += m.genMs;
    // 首 token 延迟随 assistant 消息持久化（agent/messages.ts）：历史重建后会话级首 token 均值有数可算
    if (typeof m.firstTokenMs === 'number' && m.firstTokenMs > 0) { s.ftSum += m.firstTokenMs; s.ftCount += 1; }
    if (Array.isArray(m.tool_calls)) s.steps += m.tool_calls.length;
  }
}
/** 渲染输入区下方元信息行：六项独立（输入/输出/首 token/瞬时速率/缓存/上下文），可见项之间自动 · 分隔 */
function updateComposerMeta() {
  updatePillAvg();
  updateContextRing();
  const wrap = $('#composer-meta');
  if (!wrap) return;
  const s = state.session ? state.sessionStats.get(state.session) : null;
  const u = state.session ? state.sessionUsage.get(state.session) : null;
  const live = (state.liveStream && state.liveStream.sessionId === state.session) ? state.liveStream : null;
  const en = state.language === 'en';
  const set = (sel, text) => {
    const n = $(sel);
    if (!n) return;
    n.textContent = text || '';
    n.classList.toggle('hidden', !text);
  };
  set('#composer-in', u && u.prompt > 0 ? (en ? `In ${fmtCompact(u.prompt)}` : `输入 ${fmtCompact(u.prompt)}`) : '');
  set('#composer-out', u && u.completion > 0 ? (en ? `Out ${fmtCompact(u.completion)}` : `输出 ${fmtCompact(u.completion)}`) : '');
  // 首 token：会话级均值（lap 累计 + 历史持久化重建）；会话尚无 lap 时回退当前流式请求的实时 TTFT
  const ftAvg = (s && s.ftCount > 0) ? s.ftSum / s.ftCount : ((live && live.firstTokenMs > 0) ? live.firstTokenMs : 0);
  set('#composer-ft', ftAvg > 0 ? t('composer.ft', { dur: fmtToolDur(ftAvg) }) : '');
  // 瞬时速率：仅流式生成中显示（请求吞吐估算 tps；>2.5s 无 chunk 视为停滞，回退隐藏旧值）
  const liveTps = (live && typeof live.tps === 'number' && Date.now() - _liveStreamAt <= 2500) ? live.tps : 0;
  set('#composer-speed', liveTps > 0 ? t('composer.instant', { n: `${live.estimated ? '~' : ''}${Math.round(liveTps)}` }) : '');
  let cache = '';
  if (s && u && s.cached > 0 && u.prompt > 0) {
    const pct = Math.min(100, Math.round((s.cached / u.prompt) * 100));
    cache = en ? `Cache ${pct}%` : `缓存 ${pct}%`;
  }
  set('#composer-cache', cache);
  // 会话累计成本（`$x.xxxx`，4 位小数；无估算或开关关闭时隐藏，`$` 金额无需翻译）
  set('#composer-cost', showCostOn() && u && (u.costUsd || 0) > 0 ? `$${u.costUsd.toFixed(4)}` : '');
  updateComposerMetaVisibility();
}
/** 整行显隐：任一项可见即显示；并给可见项计算 · 分隔（首个可见项无前缀，兼容任意隐藏组合） */
function updateComposerMetaVisibility() {
  const wrap = $('#composer-meta');
  if (!wrap) return;
  const visible = ['#composer-in', '#composer-out', '#composer-ft', '#composer-speed', '#composer-cache', '#composer-cost', '#composer-ctx']
    .map((sel) => $(sel))
    .filter((n) => n && !n.classList.contains('hidden') && ((n.id === 'composer-ctx') || (n.textContent || '').trim() !== ''));
  visible.forEach((n, i) => n.classList.toggle('sep', i > 0));
  wrap.classList.toggle('hidden', visible.length === 0);
}

/** 浏览新工作区：Electron 原生对话框；纯浏览器 → 页面内文件夹浏览器（服务端列目录，可导航到任意绝对路径）。
 *  浏览器 webkitdirectory 只能拿到所选文件夹的相对路径（File.path 只在 Electron 有），
 *  打开后还得再回退页面内浏览器，是多余的两步，因此纯浏览器直接走页面内目录浏览器。 */
function browseWorkspace() {
  if (window.omni && typeof window.omni.pickDirectory === 'function') {
    window.omni.pickDirectory()
      .then((dir) => {
        if (dir) switchWorkspace(dir).catch((err) => notify(t('err.workspaceSwitch', { msg: err.message }), 'error'));
      })
      // 原生对话框异常（IPC 崩溃 / 桥接失效）→ 回退页面内目录浏览器，而不是静默失败
      .catch(() => openDirPicker(state.status?.cwd || '/'));
    return;
  }
  openDirPicker(state.status?.cwd || '/');
}

/** 切换工作目录：POST /api/workspace（后端 chdir + 重建运行时 + 持久化），随后刷新状态与会话列表 */
async function switchWorkspace(dir, sessionId) {
  clearMentionCache();
  const result = await api('/api/workspace', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dir }),
  });
  if (result.redirectUrl) {
    const dest = new URL(result.redirectUrl, location.origin);
    if (sessionId) dest.searchParams.set('session', sessionId);
    if (desktopMode) dest.searchParams.set('bot', '1');
    if (petChatMode) dest.searchParams.set('petChat', '1');
    if (desktop?.stageWorkspaceDraft && (input.value || state.attachments.length)) {
      await desktop.stageWorkspaceDraft(dest.href, { text: input.value, attachments: state.attachments });
    }
    location.assign(dest.href); return;
  }
  await refreshStatus(true);
  state.sessions = await api('/api/sessions');
  renderSessionList();
}

function applySettings(patch) {
  return api('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  }).then(refreshStatus);
}

/** 模型展示标签（1.0 元数据）：provider · 上下文 k · 输出 k */
function modelLabel(m) {
  if (!m) return '';
  const bits = [];
  if (m.provider) bits.push(m.provider);
  if (m.limit?.context) bits.push(`${Math.round(m.limit.context / 1000)}k`);
  if (m.limit?.output) bits.push(`出 ${Math.round(m.limit.output / 1000)}k`);
  const name = m.displayName || m.name;
  return bits.length ? `${name} · ${bits.join(' · ')}` : name;
}


/* ---------------- SSE（+ 长轮询回退） ---------------- */
let eventPollStarted = false;
let lastEventSeq = null;

/**
 * SSE 回退：Cloudflare Quick Tunnel 等代理会把 text/event-stream 整体缓冲，
 * 浏览器连 ready 都收不到。改用长轮询 /api/events/poll：事件到达或超时即返回，
 * 能穿过缓冲代理；代价是流式输出按 ~250ms 批量到达，不是逐 token。
 */
function startEventPolling() {
  if (eventPollStarted) return;
  eventPollStarted = true;
  refreshStatus().then(() => {
    if (!state.session && state.sessions.length) selectSession(state.sessions[0].id, true);
    // 回退切换前可能有事件落在 SSE 缓冲里：重载当前会话历史补齐
    else if (state.session) selectSession(state.session, true);
    updateStatusText();
  }).catch(() => {});
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  (async () => {
    let cursor = lastEventSeq;
    let failCount = 0;
    let disconnectedNotified = false;
    for (;;) {
      try {
        const q = cursor === null ? '' : `?since=${cursor}&timeout=20`;
        const r = await fetch('/api/events/poll' + q, { cache: 'no-store' });
        if (!r.ok) {
          failCount++;
          if (failCount === 3 && !disconnectedNotified) {
            disconnectedNotified = true;
            $('#top-status-dot')?.classList.add('error');
            notify(state.language === 'en' ? 'Connection lost, reconnecting…' : '连接已断开，正在重连…', 'error');
          }
          await wait(2000);
          continue;
        }
        if (disconnectedNotified) {
          disconnectedNotified = false;
          $('#top-status-dot')?.classList.remove('error');
          notify(state.language === 'en' ? 'Reconnected' : '连接已恢复', 'success');
        }
        failCount = 0;
        const j = await r.json();
        if (j.reset) {
          // 快照恢复会写入最新游标（snap.seq）；不能用 reset 响应的旧 j.seq 覆盖，
          // 否则下一次 poll 会重放已应用事件造成重复渲染。
          await restoreServerSnapshot(true);
          cursor = lastEventSeq ?? 0;
        } else if (typeof j.seq === 'number') {
          cursor = lastEventSeq = j.seq;
        }
        for (const e of (j.reset ? [] : (j.events || []))) {
          try {
            const payload = e && typeof e.id === 'number' ? { ...e.data, _seq: e.id } : e.data;
            bus.emit(e.type, payload);
          } catch { /* ignore malformed */ }
        }
      } catch {
        failCount++;
        if (failCount === 3 && !disconnectedNotified) {
          disconnectedNotified = true;
          $('#top-status-dot')?.classList.add('error');
          notify(state.language === 'en' ? 'Connection lost, reconnecting…' : '连接已断开，正在重连…', 'error');
        }
        await wait(2000);
      }
    }
  })();
}

function connectSSE() {
  const es = new EventSource(workspaceUrl('/api/events') + (lastEventSeq === null ? '' : `?since=${lastEventSeq}`));
  let ready = false;
  let sseErrorCount = 0;
  let sseDisconnectedNotified = false;
  // 3 秒内没有收到 ready（被代理缓冲 / SSE 不可用）→ 切长轮询
  const fallbackTimer = setTimeout(() => {
    if (ready) return;
    try { es.close(); } catch { /* ignore */ }
    startEventPolling();
  }, 3000);
  es.addEventListener('ready', (event) => {
    const info = JSON.parse(event.data);
    if (info.reset) {
      lastEventSeq = typeof info.seq === 'number' ? info.seq : 0;
      restoreServerSnapshot(true).catch(() => {});
    } else if (lastEventSeq === null && typeof info.seq === 'number') {
      lastEventSeq = info.seq;
    }
    ready = true;
    clearTimeout(fallbackTimer);
  });
  const on = (name) => es.addEventListener(name, (m) => {
    try {
      const seq = Number(m.lastEventId);
      if (m.lastEventId && lastEventSeq !== null && seq <= lastEventSeq) return;
      if (m.lastEventId) lastEventSeq = seq;
      const payload = JSON.parse(m.data);
      if (m.lastEventId) payload._seq = seq;
      bus.emit(name, payload);
    } catch (e) { /* ignore malformed */ }
  });
  [
    'status', 'session.created', 'user.message', 'thinking.start', 'thinking.chunk',
    'thinking.end', 'tool.start', 'tool.result', 'tool.output', 'answer.chunk', 'answer.end', 'citation', 'continue.start', 'branch.changed', 'inbox.updated', 'mcp.gap',
    'stream.progress', 'turn.step', 'lap', 'toolsLap', 'usage', 'subagent', 'subagent.background', 'hook.output', 'auto.review',
    'error', 'run.end', 'approval.request', 'approval.resolved',
    'ask.request', 'ask.resolved', 'title', 'meta.add', 'clear',
    'workspace.changed', 'session.deleted', 'pet.changed', 'tasks.changed', 'session.workspace', 'notifications.updated',
  ].forEach(on);
  es.onerror = () => {
    const topDot = $('#top-status-dot');
    if (topDot) topDot.classList.add('error');
    if (!ready) {
      clearTimeout(fallbackTimer);
      try { es.close(); } catch { /* ignore */ }
      startEventPolling();
      return;
    }
    sseErrorCount++;
    if (sseErrorCount >= 2 && !sseDisconnectedNotified) {
      sseDisconnectedNotified = true;
      notify(state.language === 'en' ? 'Connection lost, reconnecting…' : '连接已断开，正在重连…', 'error');
    }
  };
  es.onopen = () => {
    if (sseDisconnectedNotified) {
      sseDisconnectedNotified = false;
      notify(state.language === 'en' ? 'Reconnected' : '连接已恢复', 'success');
    }
    sseErrorCount = 0;
    refreshStatus().then(() => {
      restorePending().catch(() => {});
      updateStatusText();
    }).catch(() => {});
  };
}

/* ---------------- 事件处理 ---------------- */

bus.on('notifications.updated', (ev) => {
  if (ev && Array.isArray(ev.notifications)) mergeServerNotifications(ev.notifications);
});
bus.on('ready', () => {});
bus.on('pet.changed', () => {
  petWidget?.refresh();
  if (isSettingsPaneActive('pet')) void loadPetPane();
});
bus.on('session.workspace', (ev) => {
  if (!ev || typeof ev.sessionId !== 'string' || typeof ev.cwd !== 'string') return;
  const s = state.sessions.find((x) => x.id === ev.sessionId);
  if (s) s.project = ev.cwd;
  try { renderSessionList(); } catch { /* ignore */ }
  if (state.session === ev.sessionId) void refreshStatus().catch(() => {});
});
const syncRunningSessions = (st) => {
  const list = Array.isArray(st?.runningSessions) ? st.runningSessions : (st?.running && st.runningSession ? [st.runningSession] : []);
  state.runningSessions = new Set(list);
};
bus.on('status', (s) => {
  // 多会话并发：其它会话的状态广播只同步运行集合，不覆盖当前会话的模型/权限/计划。
  if (s.sessionId && state.session && s.sessionId !== state.session) {
    syncRunningSessions(s);
    renderSessionList();
    return;
  }
  state.status = s;
  syncRunningSessions(s);
  state.planMode = !!s.planMode;
  $('#plan-mode').checked = state.planMode;
  const sp = $('#set-plan');
  if (sp) sp.checked = state.planMode;
  const sar = $('#set-auto-review');
  if (sar) sar.checked = !!s.autoReview;
  const scost = $('#set-show-cost');
  if (scost) scost.checked = s.showCost !== false;
  updateSystemNotifyCheckbox();
  const sc = $('#set-concurrency');
  if (sc) sc.value = String(s.concurrency || 3);
  updateConcurrencySlider(s.concurrency || 3);
  const nextLang = s.language === 'en' ? 'en' : 'zh';
  if (!state._langInitialized || nextLang !== state.language) applyLanguage(nextLang);
  const themeNameNow = (typeof s.themeName === 'string' && s.themeName) || state.themeName || getStoredThemeName() || 'opencode';
  state.themeName = themeNameNow;
  storeThemeName(themeNameNow);
  const theme = applyTheme(s.webTheme || 'system', themeNameNow);
  storeTheme(theme);
  if (!state.themes || state.themes.length === 0) void loadThemes();
  renderSessionList(); // 运行中状态条随 status 广播实时刷新
  updateDetails();
  updateComposer();
  updateStatusText();
  updateComposerMeta();
});

bus.on('session.created', (ev) => {
  if (!state.sessions.find((s) => s.id === ev.id)) {
    state.sessions.unshift({
      id: ev.id,
      title: ev.title || t('session.new'),
      messages: 0,
      created: Date.now(),
      updated: Date.now(),
      project: ev.project || state.status?.cwd,
    });
    renderSessionList();
  }
});

bus.on('title', (ev) => {
  if (ev.sessionId !== state.session) return;
  $('#chat-title').textContent = ev.title;
  const s = state.sessions.find((x) => x.id === ev.sessionId);
  if (s) { s.title = ev.title; renderSessionList(); updateDetails(); }
});

bus.on('user.message', (ev) => {
  if (ev.sessionId !== state.session) return;
  // steer 打断消息：loop 处理中断后经 onUserMessage 广播（无 steer 标记）。文本匹配
  // steerText 即消费「期望已插入」标记（run.end 不再补发），并渲染一次——消息只进当前轮
  // 一次（服务端 /steer 不再重复广播，修复「Cmd+Enter 一次发出两个」）
  if (state.steerText !== null && ev.text === state.steerText) {
    state.steerText = null;
    userBlock(ev.sessionId, ev.text);
    return;
  }
  // 乐观回显去重：doSend 已本地显示非 steer 用户消息，SSE 重复到达时跳过
  // 注意：纯附件消息 text 为空（''）时 _pendingUserText 仍非 null，用 !== null 而非 truthy 判定
  if (!ev.steer && state._pendingUserText !== null && ev.text === state._pendingUserText) {
    state._pendingUserText = null;
    return;
  }
  state._pendingUserText = null;
  userBlock(ev.sessionId, ev.text);
});

/* 一轮开始的 thinking 块：预建（等待真正的 reasoning chunk） */
let currentThinking = null;
bus.on('thinking.start', (ev) => {
  if (ev.sessionId !== state.session) return;
  if (currentThinking) {
    // doSend 预建的空块（尚未被 SSE 认领）→ 直接复用（位置已正确 user -> thinking，避免闪烁）；
    // 已是真实思考块（已认领/有内容）→ 新一轮 thinking 开始：收尾旧块、新建块——
    // 一次 LLM 回答可能含多个 thinking 段落（多步/交错/end 丢失），每个段落独立成块
    if (!currentThinking._claimed) { currentThinking._claimed = true; return; }
    currentThinking.finish();
    currentThinking = null;
  }
  currentThinking = startLiveThinking(ev.sessionId);
  currentThinking._claimed = true;
});
bus.on('thinking.chunk', (ev) => {
  if (ev.sessionId !== state.session) return;
  noteTokenChunk(ev.text.length);
  if (!currentThinking || !currentThinking._claimed) {
    if (currentThinking) currentThinking.finish(); // 预建空块（未认领）→ 移除，新建真实块
    currentThinking = startLiveThinking(ev.sessionId);
    currentThinking._claimed = true;
  }
  currentThinking._chars += ev.text.length;
  currentThinking._body.textContent += ev.text;
  scrollBottom();
});

/* spinner + 耗时驱动：thinking running 时每 100ms 刷新 head（spinner 帧 + 实时耗时） */
setInterval(() => {
  if (currentThinking && currentThinking._box?.classList.contains('running')) {
    spinIdx = (spinIdx + 1) % SPIN.length;
    updateThinkingHead(currentThinking, currentThinking._head, currentThinking._box);
  }
}, 100);
bus.on('thinking.end', (ev) => {
  if (ev.sessionId !== state.session) return;
  if (currentThinking) { currentThinking.finish(); currentThinking = null; }
});

let lastAnswerBlock = null; // 最近一个回答块（终答才挂拷贝/重新处理按钮）：run.end/error/cancel/历史加载时消费
let currentAssistant = null;
/* 继续生成：服务端移除旧回答前缀后广播 continue.start；客户端用带前缀的新回答块替换旧块，
 * 随后 answer.chunk 追加续写增量（run.end 时正常挂操作按钮与继续按钮）。 */
/* 服务端持久队列变更（本端/其它窗口/服务端消费）：按 sessionId 同步当前会话队列视图 */
bus.on('inbox.updated', (ev) => {
  if (ev.sessionId !== state.session) return;
  state.inbox = Array.isArray(ev.items) ? ev.items : [];
  renderQueueList();
  updateComposer();
  updateStatusText();
});
/* 消息版本分支切换完成（本端/其它端编辑、重新生成或切换版本后）：空闲时重渲染历史带出版本箭头 */
let branchRefreshTimer = null;
bus.on('branch.changed', (ev) => {
  if (ev.sessionId !== state.session) return;
  clearTimeout(branchRefreshTimer);
  branchRefreshTimer = setTimeout(() => {
    if (state.session !== ev.sessionId) return;
    if (sessionRunning() || state._sending) return;
    renderSessionHistory(ev.sessionId).catch(() => {});
  }, 60);
});
bus.on('continue.start', (ev) => {
  if (ev.sessionId !== state.session) return;
  let old = null;
  if (ev.messageIndex !== undefined) old = msgList().querySelector(`.msg.assistant[data-msg-index="${Number(ev.messageIndex)}"]`);
  if (!old) {
    const all = msgList().querySelectorAll('.msg.assistant');
    old = all.length ? all[all.length - 1] : null;
  }
  if (old) old.remove();
  if (currentAssistant) { currentAssistant._streaming = false; if (currentAssistant._paintTimer) { clearTimeout(currentAssistant._paintTimer); currentAssistant._paintTimer = null; } currentAssistant = null; }
  const b = assistantBlock(ev.sessionId, ev.messageIndex !== undefined ? { messageIndex: Number(ev.messageIndex) } : undefined);
  b._text = String(ev.prefix || '');
  b._streaming = true;
  b.paint();
  currentAssistant = b;
});
// Anthropic 流引用来源：早于正文 [citation:N] 标记到达；更新当前实时回答来源注册表（或待建 reply area）
bus.on('citation', (ev) => {
  if (ev.sessionId !== state.session) return;
  if (!ev || typeof ev.url !== 'string' || !/^https?:\/\//i.test(ev.url)) return;
  const src = { url: ev.url, title: ev.title || sourceHostname(ev.url) };
  if (currentAssistant) {
    if (!currentAssistant._sources.some((x) => x.url === src.url)) {
      currentAssistant._sources.push(src);
      currentAssistant.paint();
    }
    return;
  }
  const area = currentReplyArea || ensureLiveReplyArea(ev.sessionId);
  area.registerSources?.([src]);
});
// MCP 事件流缺口（active/truncated 或 poll truncated）：通知 toast + 当前会话时间线警示（通知中心由服务端 notifications.updated 同步）
bus.on('mcp.gap', (ev) => {
  const text = ev.text || t('notif.mcpGap', { server: ev.server || '?', event: ev.event || '?' });
  notify(text, 'info');
  if (state.session) metaLine(state.session, [`⚠ ${text}`]);
});
bus.on('answer.chunk', (ev) => {
  if (ev.sessionId !== state.session) return;
  noteTokenChunk(ev.text.length);
  if (!currentAssistant) currentAssistant = assistantBlock(ev.sessionId);
  currentAssistant._text += ev.text;
  if (!currentAssistant._paintTimer) {
    const target = currentAssistant;
    target._paintTimer = setTimeout(() => {
      target._paintTimer = null;
      if (target !== currentAssistant) return;
      target.paint();
    }, 60);
  }
});
bus.on('answer.end', (ev) => {
  if (ev.sessionId !== state.session) return;
  if (state.liveStream?.sessionId === ev.sessionId) {
    state.liveStream = null;
    updateComposerMeta();
  }
  if (currentAssistant) {
    clearTimeout(currentAssistant._paintTimer);
    currentAssistant._paintTimer = null;
    currentAssistant._streaming = false;
    currentAssistant.paint();
    currentAssistant = null;
  }
});

const currentTools = new Map(); // seq -> toolBlock（并行工具结果乱序时按 seq 配对）
bus.on('tool.start', (ev) => {
  if (ev.sessionId !== state.session) return;
  statsOf(ev.sessionId).steps += 1;
  // delegate 子代理（1.0 面板模型）：运行中不渲染流内工具卡，进入输入框上方的
  // delegate 面板（state.delegateRuns + renderDelegatePanel）；完成后 tool.result
  // 移除面板行 + 对话流留结果摘要。
  if (ev.name === 'delegate' && ev.seq != null) {
    if (!state.delegateRuns.some((r) => r.seq === ev.seq)) {
      state.delegateRuns.push({
        seq: ev.seq,
        title: ev.argsPreview || t('subagent.label'),
        status: t('subagent.running'),
        stopped: false,
        stopRequested: false,
        expanded: false,
        items: [],
        dropped: 0,
      });
      renderDelegatePanel();
    }
    state.inFlight++;
    updateComposerMeta();
    return;
  }
  let block;
  if (ev.name === 'web_search' || ev.name === 'web_fetch') {
    const area = ensureLiveReplyArea(ev.sessionId);
    block = toolBlock(ev.sessionId, ev, area.stepsEl);
  } else {
    // 非时间线工具（编辑/命令/读文件等）另起位置：已有时间线收口（思考已完成）
    if (currentReplyArea) closeLiveReplyArea({ streaming: false, hasResponse: true });
    block = toolBlock(ev.sessionId, ev);
  }
  currentTools.set(ev.seq ?? `f${currentTools.size}`, block);
  state.inFlight++;
  updateComposerMeta();
});
/* run_command 实时输出（live streaming）：按 seq 配对追加到卡片的 live 容器 */
bus.on('tool.output', (ev) => {
  if (ev.sessionId !== state.session) return;
  const key = ev.seq;
  const tool = key !== undefined ? currentTools.get(key) : null;
  if (tool && tool.appendLive) {
    // chunk 可能含多行（防御性 split：run_command 端已按 \n 拆过）
    for (const line of String(ev.chunk || '').split('\n')) tool.appendLive(line);
  }
});
bus.on('tool.result', (ev) => {
  if (ev.sessionId !== state.session) return;
  const key = ev.seq;
  // delegate 子代理完成：移除面板行 + 对话流留结果摘要卡（含明细，点击展开）
  const drIdx = state.delegateRuns.findIndex((r) => r.seq === key);
  if (drIdx >= 0) {
    const [run] = state.delegateRuns.splice(drIdx, 1);
    renderDelegatePanel();
    delegateResultBlock(ev.sessionId, ev, run);
    state.inFlight--;
    updateComposerMeta();
    return;
  }
  let currentTool = null;
  if (key !== undefined) {
    currentTool = currentTools.get(key) ?? null;
    if (currentTool) currentTools.delete(key);
  } else {
    // 兜底：无 seq 时按到达顺序配对（旧行为）
    const first = currentTools.entries().next().value;
    if (first) { currentTool = first[1]; currentTools.delete(first[0]); }
  }
  if (currentTool) currentTool.result(ev);
  state.inFlight--;
  updateComposerMeta();
});

bus.on('usage', (ev) => {
  if (ev.sessionId !== state.session) return;
  if (!state.turnUsages) state.turnUsages = [];
  // TokenUsage 可选扩展字段随单次记录保留（回合统计行可直接读取，无需再改事件链路）；
  // sessionId 是 SSE 信封键，不进用量记录；会话级累计键按需另加，这里不动
  const { sessionId: _drop, prompt, completion, total, cached, ...extra } = ev;
  state.turnUsages.push({
    prompt: prompt || 0,
    completion: completion || 0,
    total: total || ((prompt || 0) + (completion || 0)),
    cached: cached || 0,
    ...extra,
  });
  state.turnTokens.prompt += ev.prompt || 0;
  state.turnTokens.completion += ev.completion || 0;
  state.turnTokens.cached += ev.cached || 0;
  if (typeof ev.costUsd === 'number' && ev.costUsd > 0) {
    state.turnTokens.costUsd = (state.turnTokens.costUsd || 0) + ev.costUsd;
  }
  // 会话级累计（输入区下方状态行）
  const u = usageOf(ev.sessionId);
  const s = statsOf(ev.sessionId);
  u.prompt += ev.prompt || 0;
  u.completion += ev.completion || 0;
  u.total += ev.total || 0;
  u.cached += ev.cached || 0;
  if (typeof ev.costUsd === 'number' && ev.costUsd > 0) u.costUsd += ev.costUsd;
  s.cached += ev.cached || 0; // 缓存命中累计（之前漏加导致 Web 缓存恒显示 0%，对标 TUI onUsage）
  const sample = ev.generation;
  if (sample && validRateSample(sample.tokens, sample.ms)) {
    s.rateTokens = (s.rateTokens || 0) + sample.tokens;
    s.rateMs = (s.rateMs || 0) + sample.ms;
  }
  u.lastPrompt = ev.prompt || 0; // 当前上下文 = 最近一次请求的 prompt token（footer context 段）
  updateComposerMeta();
});

bus.on('subagent', (ev) => {
  if (ev.sessionId !== state.session) return;
  const sev = ev.ev;
  if (!sev) return;
  // 按工具配对 seq 更新 delegate 面板行（并行多委托各自归集）；无 seq 回退最近运行行
  let run = null;
  if (sev.seq != null) {
    run = state.delegateRuns.find((r) => r.seq === sev.seq) ?? null;
  }
  if (!run) {
    run = [...state.delegateRuns].reverse().find((r) => !r.stopped && !r.stopRequested) ?? null;
  }
  if (run) {
    if (sev.type === 'start') {
      run.status = sev.depth > 0 ? t('subagent.depth', { n: sev.depth }) : t('subagent.running');
    } else if (sev.type === 'step') {
      run.status = `${sev.tool || t('subagent.thinking')} ${sev.step}/${sev.maxSteps}`;
    } else if (sev.type === 'think') {
      const txt = String(sev.text || '').slice(0, 400);
      if (txt) { run.items.push({ kind: 'think', text: txt }); trimRun(run); }
    } else if (sev.type === 'toolStart') {
      run.items.push({ kind: 'tool', text: sev.argsPreview || sev.text || t('subagent.work') });
      run.status = `⠋ ${sev.text || t('subagent.work')}…`;
      trimRun(run);
    } else if (sev.type === 'toolEnd') {
      const head0 = String((sev.outputPreview || [])[0] || '').split('\n')[0];
      run.items.push({ kind: 'result', text: head0 || (sev.toolOk === false ? t('tool.failed') : t('tool.noOutput')), ok: sev.toolOk !== false });
      trimRun(run);
    } else if (sev.type === 'stopped') {
      run.stopped = true;
      run.status = t('subagent.stopped');
    } else if (sev.type === 'end') {
      run.status = sev.status === 'ok' ? t('subagent.doneSteps', { n: sev.steps || 0 }) : t('tool.failed');
    }
    renderDelegatePanel();
  } else {
    // 无面板行（/orchestrate worker 等无 seq 流卡）：回退找 currentTools 里的 delegate 卡
    let block = null;
    if (sev.seq != null) block = currentTools.get(sev.seq) ?? null;
    if (!block) {
      for (const [, tb] of currentTools) {
        if (tb._data && tb._data.name === 'delegate') { block = tb; break; }
      }
    }
    if (block && block.subagent) block.subagent(sev);
  }
  if (sev.type === 'start') {
    state.inFlight++;
  } else if (sev.type === 'end') {
    state.inFlight--;
  }
  updateComposerMeta();
});

/* delegate 明细截断（超出 120 条丢最早） */
function trimRun(run) {
  const MAX = 120;
  if (run.items.length > MAX) {
    const drop = run.items.length - MAX;
    run.items.splice(0, drop);
    run.dropped += drop;
  }
}

/* 输入框上方 delegate 面板全量重绘（运行中的子代理；点击展开明细 + ⏹ 停止） */
function renderDelegatePanel() {
  const panel = $('#delegate-panel');
  if (!panel) return;
  const runs = state.delegateRuns;
  if (!runs.length) { panel.classList.add('hidden'); panel.innerHTML = ''; return; }
  panel.classList.remove('hidden');
  panel.innerHTML = '';
  for (const run of runs) {
    const item = el('div', 'dp-item' + (run.expanded ? ' open' : ''));
    const head = el('button', 'dp-head');
    const arrow = el('span', 'dp-arrow', '▶');
    const title = el('span', 'dp-title', run.title);
    const status = el('span', 'dp-status' + (run.stopped || run.stopRequested ? ' stopped' : ' running'), run.status);
    head.appendChild(arrow); head.appendChild(title); head.appendChild(status);
    head.addEventListener('click', () => {
      run.expanded = !run.expanded;
      renderDelegatePanel();
    });
    item.appendChild(head);
    const body = el('div', 'dp-body');
    if (run.dropped > 0) body.appendChild(el('div', 'dp-more', t('subagent.earlierDropped', { n: run.dropped })));
    // 明细最多显示最近 40 条（DOM 防爆）
    const shown = run.items.slice(-40);
    if (run.items.length > 40 && run.dropped === 0) {
      body.appendChild(el('div', 'dp-more', t('subagent.earlierDropped', { n: run.items.length - 40 })));
    }
    for (const it of shown) {
      if (it.kind === 'think') body.appendChild(el('div', 'dp-think', `💭 ${it.text}`));
      else if (it.kind === 'tool') body.appendChild(el('div', 'dp-tool', `→ ${it.text}`));
      else body.appendChild(el('div', 'dp-result' + (it.ok === false ? ' err' : ''), `${it.ok === false ? '✗' : '✓'} ${it.text}`));
    }
    if (run.stopped || run.stopRequested) {
      body.appendChild(el('div', 'dp-stopped', t('subagent.stoppedBtn')));
    } else {
      const stopBtn = el('button', 'dp-stop', t('subagent.stop'));
      stopBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        run.stopRequested = true;
        run.status = t('subagent.stopping');
        stopBtn.disabled = true;
        stopBtn.textContent = t('subagent.stopping');
        renderDelegatePanel();
        fetch(`/api/sessions/${encodeURIComponent(state.session)}/subagents/stop`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ seq: run.seq }),
        }).catch(() => {
          run.stopRequested = false;
          renderDelegatePanel();
        });
      });
      body.appendChild(stopBtn);
    }
    item.appendChild(body);
    panel.appendChild(item);
  }
}

/* delegate 完成 → 对话流结果摘要卡（点击展开明细） */
function delegateResultBlock(sessionId, r, run) {
  setEmptyState(false);
  const b = makeBlock('tool', sessionId);
  const wrap = el('div', 'msg');
  const stopped = run.stopped || run.stopRequested;
  const ok = r.ok && !stopped;
  const card = el('div', 'tool-card');
  const head = el('div', 'tc-head');
  head.innerHTML = `<span class="tc-cmd">${esc(t('subagent.label'))}</span> <span class="tc-delegate-task">${esc(run.title)}</span>`;
  const st = el('span', 'tc-state');
  st.textContent = ok ? t('tool.ok') : t('tool.failed');
  if (stopped) st.textContent = t('subagent.stopped');
  head.appendChild(st);
  const body = el('div', 'tc-body');
  body.classList.add('hidden');
  head.addEventListener('click', () => {
    body.classList.toggle('hidden');
    if (!body.classList.contains('hidden')) paint();
  });
  const paint = () => {
    body.innerHTML = '';
    if (run.dropped > 0) body.appendChild(el('div', 'tc-live-meta', t('subagent.earlierDropped', { n: run.dropped })));
    for (const it of run.items.slice(-60)) {
      if (it.kind === 'think') body.appendChild(el('div', 'tc-sub-think', `💭 ${it.text}`));
      else if (it.kind === 'tool') body.appendChild(el('div', 'tc-sub-tool', `→ ${it.text}`));
      else body.appendChild(el('div', 'tc-sub-result' + (it.ok === false ? ' err' : ''), `${it.ok === false ? '✗' : '✓'} ${it.text}`));
    }
    if (stopped) body.appendChild(el('div', 'tc-sub-stopped', t('subagent.stoppedBtn')));
  };
  paint();
  card.appendChild(head); card.appendChild(body);
  wrap.appendChild(card);
  msgList().appendChild(wrap);
  scrollBottom();
}

bus.on('run.end', async (ev) => {
  if (ev.sessionId && ev.reason === 'completed') {
    pushWebNotification({
      category: 'done', sessionId: ev.sessionId, text: t('notif.doneText'),
      ...(ev._seq != null ? { key: 'event:' + (state.status?.notifNamespace ? state.status.notifNamespace + ':' : '') + ev._seq + ':done' } : {}),
    });
  }
  state.runningSessions.delete(ev.sessionId);
  state._localRunning.delete(ev.sessionId);
  statsOf(ev.sessionId).turns += 1; // 状态行：轮次累计
  updateComposerMeta();
  if (ev.sessionId !== state.session) { refreshSessions(); return; }
  currentTools.clear(); // 取消/打断时部分工具可能无 result 到达，清理避免错配下一轮
  // 回合结束兜底：delegate 面板清空（正常路径 tool.result 已逐个移除；取消/异常时残留）
  state.delegateRuns.length = 0;
  renderDelegatePanel();
  const endStopped = ev.reason !== 'completed';
  if (currentThinking) { currentThinking.finish({ stopped: endStopped }); currentThinking = null; }
  if (currentAssistant) {
    if (currentAssistant._paintTimer) { clearTimeout(currentAssistant._paintTimer); currentAssistant._paintTimer = null; }
    currentAssistant._streaming = false;
    currentAssistant.paint();
    currentAssistant = null;
  }
  if (currentReplyArea) closeLiveReplyArea({ streaming: false, hasResponse: !endStopped, stopped: endStopped });
  // 刷新/切回期间恢复的会话（_restoredMidRun）：此时本轮已完整落盘——从历史重渲染，
  // 补齐刷新前已发出但未持久化的 thinking/tool 块（先于统计行，避免被覆盖）
  if (state._restoredMidRun) {
    state._restoredMidRun = false;
    await renderSessionHistory(ev.sessionId).catch(() => {});
  }
  revealLastAnswer(); // 本轮真正结束：只在最后一个回答块上挂 拷贝/重新处理
  // 本轮统计行（对标 GUI 样式：Build · 模型 · 耗时 · 首 token · 速率 + Tokens 表格）
  // 注意：必须用本轮累计（turnLlmMs/turnGenMs/turnTokens/turnFirstToken），不能用会话累计 s/u——
  // 之前误传 s.llmMs/s.genMs/u.completion 导致每轮 footer 都等于会话平均（与底部状态行一致）
  const usages = state.turnUsages || [];
  const modelName = state.status?.model || 'Omni';
  renderTurnFooter(ev.sessionId, {
    usages,
    model: modelName,
    durMs: state.turnLlmMs || 0,
    genMs: state.turnGenMs || 0,
    tokens: state.turnTokens,
    completion: state.turnTokens.completion,
    firstTokenAvg: state.turnFirstTokenCount > 0 ? state.turnFirstTokenSum / state.turnFirstTokenCount : null,
  });
  state.turnUsages = [];
  state.turnTokens = { prompt: 0, completion: 0, cached: 0, costUsd: 0 };
  state.turnLlmMs = 0;
  state.turnGenMs = 0;
  state.turnFirstTokenSum = 0;
  state.turnFirstTokenCount = 0;
  state.inFlight = 0;
  if (state.liveStream?.sessionId === ev.sessionId) state.liveStream = null;
  updateComposerMeta();
  refreshSessions().then(updateDetails);
  scrollBottom(false);

  // 服务端持久队列在 run.end（completed）后自动出队并启动下一轮（OpenCode inbox 对等）；
  // 客户端仅保留 steerText 本地兜底（服务端未消费的打断消息），不再自行消费 queue。
  // 出错/取消/超步数后服务端不自动出队，队列保留待重试或取回。
  const canAuto = ev.reason === 'completed';
  if (canAuto && state.steerText) {
    const next = state.steerText;
    state.steerText = null;
    renderQueueList();
    state._sending = true;
    void doSend(next);
  } else {
    if (canAuto && state.steerText) state.steerText = null; // 成功完成：steer 已插入本轮，清槽
    renderQueueList();
    updateComposer();
    updateStatusText();
  }
  void refreshInbox(ev.sessionId);
});

// turn.step：本轮第 N 步
bus.on('turn.step', (ev) => {
  if (ev.sessionId !== state.session) return;
});

// stream.progress：流式生成实时速率与用量（tps=请求吞吐估算速率；_liveStreamAt 用于停滞后回退）
let _liveStreamAt = 0;
bus.on('stream.progress', (ev) => {
  if (ev.sessionId !== state.session) return;
  state.liveStream = ev;
  _liveStreamAt = Date.now();
  updateComposerMeta();
});

// lap：LLM 请求墙钟 / 首 token / 生成耗时（tok/s 用 genMs——排除首 token 等待）
bus.on('lap', (ev) => {
  if (ev.sessionId !== state.session) return;
  if (state.liveStream?.sessionId === ev.sessionId) state.liveStream = null;
  const s = statsOf(ev.sessionId);
  s.llmMs += ev.llmMs || 0;
  state.turnLlmMs += ev.llmMs || 0;
  if (ev.firstTokenMs != null) {
    state.turnFirstTokenSum += ev.firstTokenMs;
    state.turnFirstTokenCount++;
    s.ftSum += ev.firstTokenMs; // 会话级首 token 累计（元信息行均值用）
    s.ftCount += 1;
  }
  if (ev.genMs != null) { s.genMs += ev.genMs; state.turnGenMs += ev.genMs; }
  updateComposerMeta();
});

// toolsLap：工具执行墙钟
bus.on('toolsLap', (ev) => {
  if (ev.sessionId !== state.session) return;
  statsOf(ev.sessionId).toolsMs += ev.toolsMs || 0;
  updateComposerMeta();
});

// hook.output：Hook 输出回显
bus.on('hook.output', (ev) => {
  if (!ev.lines || !ev.lines.length) return;
  if (ev.sessionId && ev.sessionId !== state.session) return;
  metaLine(ev.sessionId || state.session, [`${ev.event || 'hook'}: ${ev.lines[0]}`]);
});

// auto.review：AI 自动审批结果（2026-09 补课）
bus.on('auto.review', (ev) => {
  if (ev.sessionId && ev.sessionId !== state.session) return;
  const mark = ev.approve ? '✓ 自动批准' : '✗ 自动拒绝';
  metaLine(ev.sessionId || state.session, [`auto-review ${mark} ${ev.tool || ''}${ev.reason ? ` · ${ev.reason}` : ''}`]);
});

// subagent.background：后台子代理完成（2026-09 FLT；结果已注入对话）
bus.on('subagent.background', (ev) => {
  const ok = ev.status === 'ok';
  if (ev.sessionId) {
    pushWebNotification({
      category: ok ? 'subagent' : 'error', sessionId: ev.sessionId,
      text: t(ok ? 'notif.subagentDone' : 'notif.subagentFailed', { name: ev.name || 'delegate' }),
      ...(ev._seq != null ? { key: 'event:' + (state.status?.notifNamespace ? state.status.notifNamespace + ':' : '') + ev._seq + ':subagent' } : {}),
    });
  }
  if (ev.sessionId && ev.sessionId !== state.session) return;
  const line = `${ok ? '✓' : '✗'} 后台子代理「${ev.name}」${ok ? '完成' : '失败'} · ${((ev.durationMs || 0) / 1000).toFixed(1)}s（结果已注入对话）`;
  metaLine(ev.sessionId || state.session, [line]);
  notify(line, ok ? 'success' : 'error');
});

bus.on('error', (ev) => {
  if (ev.sessionId) {
    pushWebNotification({
      category: 'error', sessionId: ev.sessionId,
      text: t('notif.errorText', { msg: String(ev.message || '').slice(0, 180) }),
      ...(ev._seq != null ? { key: 'event:' + (state.status?.notifNamespace ? state.status.notifNamespace + ':' : '') + ev._seq + ':error' } : {}),
    });
  }
  if (ev.sessionId !== state.session) return;
  metaLine(ev.sessionId, [`✗ ${ev.model ? `[${ev.model}] ` : ''}${ev.message}`]);
  const topDot = $('#top-status-dot');
  if (topDot) topDot.classList.add('error');
  // 错误已知即停（不等 run.end）：立即收尾 thinking/回答块 + 复位发送按钮与 placeholder，
  // 避免「错误已显示但 spinner/圆环还在转」的中间态（慢持久化时 error 与 run.end 有间隙）
  state.runningSessions.delete(ev.sessionId);
  state._localRunning.delete(ev.sessionId);
  if (currentThinking) { currentThinking.finish({ stopped: true }); currentThinking = null; }
  if (currentReplyArea) closeLiveReplyArea({ streaming: false, hasResponse: false, stopped: true });
  if (currentAssistant) {
    if (currentAssistant._paintTimer) { clearTimeout(currentAssistant._paintTimer); currentAssistant._paintTimer = null; }
    currentAssistant.stopCursor();
    currentAssistant = null;
  }
  revealLastAnswer(); // 出错：残存回答也算终答，允许拷贝/重试
  currentTools.clear();
  stopRunRing();
  updateComposer();
  scrollBottom(false);
});

bus.on('approval.request', (ev) => {
  pushWebNotification({
    category: 'permission', sessionId: ev.sessionId, refId: ev.approvalId,
    ...(ev.approvalId ? { key: 'ref:approval:' + ev.approvalId } : {}),
    text: t('notif.permissionText', { tool: ev.tool || 'tool', summary: String(ev.summary || ev.reason || '').split('\n')[0].slice(0, 140) }),
  });
  interactionCard({ ...ev, type: 'approval', id: ev.approvalId });
  scrollBottom(false);
});
bus.on('approval.resolved', (ev) => {
  markNotificationsByRef(ev.approvalId);
  const key = `${ev.sessionId}:approval:${ev.approvalId}`;
  const w = state.waiters.get(key);
  if (w) removeInteractionCard(w);
  const label = ev.allow
    ? (ev.remember ? t('approval.allowedSession') : t('approval.allowed'))
    : (ev.feedback ? t('approval.deniedFeedback', { feedback: ev.feedback }) : t('approval.denied'));
  if (ev.sessionId === state.session) {
    metaLine(ev.sessionId, [label]);
  } else {
    metaLine(ev.sessionId, [`${label}（${sessionLabel(ev.sessionId)}）`]);
  }
});
bus.on('ask.request', (ev) => {
  const qText = Array.isArray(ev.questions) && ev.questions[0]?.question ? ev.questions[0].question : (ev.question || '');
  pushWebNotification({
    category: 'question', sessionId: ev.sessionId, refId: ev.askId,
    ...(ev.askId ? { key: 'ref:ask:' + ev.askId } : {}),
    text: t('notif.questionText', { question: String(qText).slice(0, 140) }),
  });
  interactionCard({ ...ev, type: 'ask', id: ev.askId });
  scrollBottom(false);
});
bus.on('ask.resolved', (ev) => {
  markNotificationsByRef(ev.askId);
  const key = `${ev.sessionId}:ask:${ev.askId}`;
  const w = state.waiters.get(key);
  if (w) removeInteractionCard(w);
  if (ev.sessionId === state.session) {
    if (ev.choices === null && !Array.isArray(ev.answers)) {
      userBlock(ev.sessionId, t('ask.userCancelled'));
    } else if (Array.isArray(ev.answers)) {
      const parts = ev.answers.map((a, i) => `${i + 1}. ${(Array.isArray(a) && a.length ? a.join('、') : t('ask.unanswered'))}`).join('；');
      userBlock(ev.sessionId, t('ask.userChoiceMulti', { answers: parts }));
    } else {
      userBlock(ev.sessionId, ev.choices && ev.choices.length ? t('ask.userChoice', { choices: ev.choices.join('、') }) : t('ask.userCancelled'));
    }
  }
});

bus.on('meta.add', (ev) => {
  if (ev.sessionId !== state.session) return;
  metaLine(ev.sessionId, [ev.text]);
});
bus.on('workspace.changed', () => {
  clearMentionCache();
  refreshStatus().catch(() => {});
  api('/api/sessions')
    .then((list) => {
      state.sessions = list;
      renderSessionList();
    })
    .catch(() => {});
});
bus.on('clear', (ev) => {
  if (ev.sessionId !== state.session) return;
  state.historyCache = null; // 上下文已清空：缓存作废
  clearMessages();
});
// 会话删除广播：列表移除 + 清理该会话待处理卡片；若为当前打开的会话回草稿态
bus.on('session.deleted', (ev) => {
  clearWaitersForSession(ev.sessionId);
  state.sessions = state.sessions.filter((x) => x.id !== ev.sessionId);
  renderSessionList();
  if (state.session === ev.sessionId) {
    state.session = null;
    state.historyCache = null;
    clearPendingMessages();
    clearMessages();
    $('#chat-title').textContent = t('session.new');
    renderWelcome();
    updateComposer();
    updateStatusText();
  }
});
/* ---------------- 会话列表刷新 ---------------- */
function refreshSessions() {
  return api('/api/sessions').then((list) => {
    state.sessions = list;
    renderSessionList();
    const s = state.sessions.find((x) => x.id === state.session);
    if (s) {
      $('#chat-title').textContent = s.title || t('session.title');
    }
    updateDetails();
  }).catch(() => {});
}

/* ---------------- 斜杠命令 ---------------- */
const SLASH_COMMANDS = [
  { name: '/status', desc: '会话状态汇总（含上下文用量）' },
  { name: '/context', desc: '调整上下文窗口（无参数打开面板，256|400|512|750|1000K · 默认）' },
  { name: '/clear', desc: '清空当前会话上下文' },
  { name: '/new', desc: '新会话（旧会话保留在列表，可切换找回）' },
  { name: '/plan', desc: '切换计划模式（只读调研，直接切换开关）' },
  { name: '/permission', desc: '权限面板切换（无参数打开面板，有参数直接切换）' },
  { name: '/model', desc: '模型面板切换（无参数打开面板，/model <名> 直接切换）' },
  { name: '/variants', desc: '思考级别面板切换（无参数打开面板，有参数直接切换）' },
  { name: '/undo', desc: '撤销最近的文件修改（all = 全部）' },
  { name: '/redo', desc: '重做上次撤销（all = 全部）' },
  { name: '/compact', desc: '手动压缩上下文为摘要' },
  { name: '/recap', desc: '总结当前对话（只读）' },
  { name: '/review', desc: '代码审查（typecheck + git diff）' },
  { name: '/btw', desc: '旁问（不打断任务，只读工具查证，答案不进对话历史；--keep 留下）', needsArg: true },
  { name: '/diff', desc: '查看未提交改动（--stat 只看统计 · --full 不截断）' },
  { name: '/rewind', desc: '检查点三模式（无参数开面板，/rewind <N> 预览，/rewind <N> --code|--chat|--both）' },
  { name: '/tasks', desc: '子代理任务中心（无参数开面板；show <id> · resume <id> <追问> · stop <id|seq>）' },
  { name: '/trace', desc: '查看运行轨迹账本' },
  { name: '/agents', desc: '查看子代理配置与定义' },
  { name: '/orchestrate', desc: '并行编排（fan-out delegate → 汇总 → 审查）', needsArg: true },
  { name: '/goal', desc: '目标机制（自动推导验收标准并循环执行）', needsArg: true },
  { name: '/loop', desc: '/goal 别名', needsArg: true },
  { name: '/thinking', desc: '展开/收起全部思考过程' },
  { name: '/skill', desc: '技能管理（设置 → 技能页列表/新建/查看，或 find/add/show）' },
  { name: '/init', desc: '生成 AGENTS.md 项目记忆（--global 全局）' },
  { name: '/export', desc: '导出会话（打开选项面板：Markdown/JSON、位置、思考/工具/脱敏、复制或保存）' },
  { name: '/mcp', desc: 'MCP 管理（设置 → MCP 页可视化增删/重连/登录，或 resources/prompts/install）' },
  { name: '/rename', desc: '重命名会话（无参数弹窗输入，有参数直接改名）' },
  { name: '/session', desc: '会话切换面板（无参数打开面板，有参数直接跳转）' },
  { name: '/resume', desc: '会话切换面板（无参数打开面板，有参数直接跳转）' },
  { name: '/doctor', desc: '环境诊断（Node/API/配置）' },
  { name: '/spec', desc: '规格三件套（/spec <特性>）：requirements(EARS)/design/tasks 落盘 .omni/specs/', needsArg: true },
  { name: '/preset', desc: '能力一键预设（/preset browser 安装浏览器自动化双雄 MCP）', needsArg: true },
  { name: '/settings', desc: '打开设置面板（/settings <面板> 直达 · help 帮助 · models 模型能力快照）' },
  // 以下为 Web/共享 Server 已实现、原补全覆盖缺失的命令（逐项核对 src/web/server.ts 或前端本地实现）
  { name: '/team', desc: 'Team 任务看板（共享任务、未投递消息与后台子代理）' },
  { name: '/usage', desc: '会话 token 用量与成本报告' },
  { name: '/fork', desc: '分叉当前会话（无参数打开面板：完整会话或从某条用户消息分叉；/fork <N> 保留前 N 条）' },
  { name: '/worktree', desc: '托管 worktree 面板（列表/新建并切换/切换/删除）' },
  { name: '/notifications', desc: '通知中心（分类/未读；/notifications [category|read|clear]）' },
  { name: '/automations', desc: '定时自动化（every/at/cron + prompt/shell；暂停/恢复/立即执行/删除）' },
  { name: '/pin', desc: '置顶/取消置顶当前会话' },
  { name: '/archive', desc: '归档当前会话（侧栏已归档组中可见）' },
  { name: '/unarchive', desc: '取消归档当前会话' },
  { name: '/send', desc: '向指定会话排队发送消息（/send <会话id> <消息>）', needsArg: true },
  { name: '/memory-apply', desc: '应用待提交的项目记忆（.omni/memory-pending.md → AGENTS.md）' },
  { name: '/copy', desc: '复制最后一条助手回复到剪贴板' },
  { name: '/pwd', desc: '显示当前工作目录（status.cwd）' },
  { name: '/stop', desc: '停止当前运行中的任务（空闲时提示）' },
  { name: '/warnings', desc: '查看本会话保留的警告（MCP/信任/网络降级）' },
  { name: '/rollout', desc: '查看当前会话文件路径' },
  { name: '/hooks', desc: '查看生效中的生命周期 hooks' },
  { name: '/skills', desc: '/skill 复数别名（列出或管理技能）' },
  { name: '/plugin', desc: '查看已安装插件（安装/启停请到设置 → 插件）' },
  { name: '/plugins', desc: '查看插件列表（只读；管理请到设置 → 插件）' },
  { name: '/auto', desc: '切换 AI 自动审批（/auto on|off，缺省翻转）' },
  { name: '/cd', desc: '切换工作区（Web 请用设置 → 通用 → 工作区或侧栏工作区）' },
  { name: '/vim', desc: 'Vim 键位说明（仅 TUI 输入框生效）' },
  { name: '/help', desc: '命令帮助（已迁移到 /settings help）' },
  { name: '/models', desc: '模型能力快照（已迁移到 /settings models）' },
];

const cmdPalette = $('#cmd-palette');
const mentionPop = $('#mention-pop');
let cmdSelIdx = 0;
let cmdFiltered = [];
let mentionItems = [];
let mentionSelIdx = 0;
let mentionAtPos = -1; // @ 符在输入框中的位置

/* ---------------- @ 提及文件 ---------------- */
const mentionCache = new Map(); // query -> { items, exp }
function clearMentionCache() { mentionCache.clear(); }
async function listMentionCandidates(query) {
  const now = Date.now();
  const hit = mentionCache.get(query);
  if (hit && hit.exp > now) return hit.items;
  try {
    const results = await api('/api/files?q=' + encodeURIComponent(query));
    mentionCache.set(query, { items: results, exp: Date.now() + 2000 });
    if (mentionCache.size > 100) {
      for (const [k, v] of mentionCache) if (v.exp <= Date.now()) mentionCache.delete(k);
    }
    return results;
  } catch {
    return [];
  }
}

let mentionRenderId = 0; // 防止异步竞态
function closeMentionPop() {
  mentionRenderId++; // 关闭/离开 @ 后，迟到查询不得重新打开列表。
  mentionPop.classList.add('hidden');
  mentionItems = [];
}
async function renderMention(query) {
  const myId = ++mentionRenderId;
  const items = await listMentionCandidates(query);
  // 如果在等待期间用户又输入了新字符，丢弃这次结果
  if (myId !== mentionRenderId) return;
  mentionItems = items;
  mentionSelIdx = 0;
  if (!mentionItems.length) {
    mentionPop.classList.add('hidden');
    return;
  }
  ensureBotExpanded();
  mentionPop.innerHTML = '';
  mentionItems.forEach((item, i) => {
    const row = el('div', 'mention-item' + (i === 0 ? ' selected' : ''));
    const label = item.isDir ? item.name + '/' : item.name;
    row.innerHTML = '<span class="mention-label">' + esc(label) + '</span>';
    if (!item.isDir) {
      const sub = el('span', 'mention-path', item.path);
      row.appendChild(sub);
    }
    row.addEventListener('click', () => {
      insertMention(item);
    });
    mentionPop.appendChild(row);
  });
  mentionPop.classList.remove('hidden');
}

function moveMentionSel(delta) {
  if (!mentionItems.length) return;
  mentionSelIdx = (mentionSelIdx + delta + mentionItems.length) % mentionItems.length;
  const items = mentionPop.querySelectorAll('.mention-item');
  items.forEach((n, i) => n.classList.toggle('selected', i === mentionSelIdx));
  // 选中项滚进可视区（文件较多超出 max-height 时保证当前项可见）
  const cur = items[mentionSelIdx];
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

function acceptMention() {
  if (mentionSelIdx < mentionItems.length) {
    insertMention(mentionItems[mentionSelIdx]);
  }
}

function insertMention(item) {
  // 从 mentionAtPos+1 到 selectionStart 替换为路径
  const before = input.value.slice(0, mentionAtPos + 1);
  const after = input.value.slice(input.selectionStart);
  const insert = item.path + (item.isDir ? '/' : ' ');
  input.value = before + insert + after;
  const newCursor = (before + insert).length;
  input.setSelectionRange(newCursor, newCursor);
  autoResize();
  input.focus();
  if (item.isDir) {
    // 目录项继续保持弹窗并列出子目录候选，方便逐层钻取
    renderMention(item.path + '/');
  } else {
    closeMentionPop();
  }
}

function renderCmdPalette(query) {
  const q = query.toLowerCase();
  cmdFiltered = SLASH_COMMANDS.filter((c) =>
    c.name.toLowerCase().startsWith(q) || c.desc.toLowerCase().includes(q)
  );
  cmdSelIdx = 0;
  if (!cmdFiltered.length) {
    cmdPalette.classList.add('hidden');
    return;
  }
  ensureBotExpanded();
  cmdPalette.innerHTML = '';
  cmdFiltered.forEach((c, i) => {
    const item = el('div', 'cmd-item' + (i === 0 ? ' selected' : ''));
    item.innerHTML = '<span class="cmd-name">' + esc(c.name) + '</span><span class="cmd-desc">' + esc(c.desc) + '</span>';
    item.addEventListener('click', () => {
      input.value = c.name + ' ';
      cmdPalette.classList.add('hidden');
      autoResize();
      input.focus();
    });
    cmdPalette.appendChild(item);
  });
  cmdPalette.classList.remove('hidden');
}

function moveCmdSel(delta) {
  const max = cmdFiltered.length;
  if (!max) return;
  cmdSelIdx = (cmdSelIdx + delta + max) % max;
  const items = cmdPalette.querySelectorAll('.cmd-item');
  items.forEach((n, i) => n.classList.toggle('selected', i === cmdSelIdx));
  // 选中项滚进可视区（列表超出 max-height 时上下键能预览到最下面的 item）
  const cur = items[cmdSelIdx];
  if (cur) cur.scrollIntoView({ block: 'nearest' });
}

function acceptCmdSel() {
  const items = cmdPalette.querySelectorAll('.cmd-item');
  if (cmdSelIdx < items.length) {
    const name = cmdFiltered[cmdSelIdx].name;
    input.value = name + ' ';
    cmdPalette.classList.add('hidden');
    autoResize();
  }
}

/* 命令输出面板：text = 等宽纯文本（默认）；markdown = 富文本（review/agents 等长文）；
 * diff = 统一 diff 着色视图（/diff，与对话流 write_file diff 同源渲染）。 */
let _cmdCloseTimer = null;
let _cmdOpenedAt = 0;
function openCmdPanel(lines, format) {
  if (_cmdCloseTimer) { clearTimeout(_cmdCloseTimer); _cmdCloseTimer = null; }
  closeAllComposerPops();
  ensureBotExpanded();
  const panel = $('#cmd-panel');
  panel.style.cssText = '';
  const body = $('#cmd-panel-body');
  body.innerHTML = '';
  if (lines.length === 0) {
    body.appendChild(el('div', 'cmd-empty', t('cmd.none')));
  } else if (format === 'diff' && window.OmniMarkdown && window.OmniMarkdown.renderDiff) {
    const wrap = el('div', 'md-body');
    wrap.innerHTML = window.OmniMarkdown.renderDiff(lines.join('\n'), '');
    body.appendChild(wrap);
  } else if (format === 'markdown') {
    const wrap = el('div', 'md-body');
    wrap.innerHTML = mdToHtml(lines.join('\n'), { final: true });
    body.appendChild(wrap);
  } else {
    const pre = el('pre', 'cmd-output');
    pre.textContent = lines.join('\n');
    body.appendChild(pre);
  }
  panel.classList.remove('hidden');
  document.body.classList.add('cmd-open');
  _cmdOpenedAt = Date.now();
  // 自动滚动到顶部
  body.scrollTop = 0;
}
function closeCmdPanel() {
  const panel = $('#cmd-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  if (_cmdCloseTimer) { clearTimeout(_cmdCloseTimer); _cmdCloseTimer = null; }
  panel.style.animation = 'none';
  panel.style.opacity = '0';
  panel.style.transform = 'translate(-50%, -52%) scale(.96)';
  panel.style.transition = 'opacity .15s var(--ease), transform .15s var(--ease)';
  _cmdCloseTimer = setTimeout(() => {
    _cmdCloseTimer = null;
    panel.classList.add('hidden');
    panel.style.cssText = '';
    document.body.classList.remove('cmd-open');
  }, 150);
}
$('#btn-close-cmd').addEventListener('click', closeCmdPanel);
$('#cmd-panel').addEventListener('click', (e) => {
  if (e.target === $('#cmd-panel')) closeCmdPanel();
});
document.addEventListener('click', (e) => {
  if (!document.body.classList.contains('cmd-open')) return;
  if (Date.now() - _cmdOpenedAt < 50) return;
  const panel = $('#cmd-panel');
  if (!panel || panel.classList.contains('hidden')) return;
  if (!panel.contains(e.target)) closeCmdPanel();
});

/* —— 斜杠命令与 Web UI 联动（输入区命令直达真实功能，不只弹面板） ——
 * 有原生 UI 的命令走 UI（面板/弹窗/下载/切换），无 UI 的才走后端 /api/command 面板展示：
 *   模型/权限/计划/设置/检查点/分叉/导出/重命名/会话切换 → 原生 UI；
 *   /diff（diff 着色）/review·/agents（markdown 富文本）/其余纯文本 → cmd-panel 展示。
 * 后端联动型（/plan 带参切换类）走 /api/command 但渲染为右上角通知 + 状态刷新，
 * 不再弹 cmd-panel，保证“执行结果落到界面上”。 */
function parseSlash(cmd) {
  const s = String(cmd || '').trim();
  const sp = s.indexOf(' ');
  if (sp < 0) return { base: s, arg: '' };
  return { base: s.slice(0, sp), arg: s.slice(sp + 1).trim() };
}
/** 打开设置面板并直达指定 pane（general/theme/pet/apikey/shortcuts/about；大小写/中文别名兼容） */
function openSettingsPane(arg) {
  const wasPetActive = $(`#settings-modal .settings-pane[data-pane="pet"]`)?.classList.contains('active');
  openSettings();
  const a = String(arg || '').trim().toLowerCase();
  if (!a) return;
  const alias = {
    general: 'general', '通用': 'general',
    theme: 'theme', '主题': 'theme',
    pet: 'pet', '宠物': 'pet',
    apikey: 'apikey', api: 'apikey', model: 'apikey', '模型': 'apikey', '模型配置': 'apikey',
    mcp: 'mcp',
    skills: 'skills', skill: 'skills', '技能': 'skills',
    plugins: 'plugins', plugin: 'plugins', '插件': 'plugins',
    history: 'history', data: 'history', backup: 'history', '数据': 'history', '历史': 'history', '备份': 'history',
    shortcuts: 'shortcuts', shortcut: 'shortcuts', '快捷键': 'shortcuts',
    about: 'about', '关于': 'about',
  };
  const target = alias[a] || alias[a.split(/\s+/)[0]] || null;
  if (!target) return;
  activateSettingsPane(target);
  if (target === 'mcp') loadMcpPane();
  else if (target === 'skills') loadSkillPane();
  else if (target === 'plugins') loadPluginPane();
  else if (target === 'pet' && !wasPetActive) void loadPetPane();
}
/** 设置面板直达某 pane（导航与内容同步切换） */
function activateSettingsPane(pane) {
  document.querySelectorAll('.settings-nav-item').forEach((n) => n.classList.toggle('active', n.dataset.pane === pane));
  document.querySelectorAll('#settings-modal .settings-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === pane));
}
/** 设置 · 数据页：历史 ZIP 导出/导入（DeepSeek chat-demo exportHistory/importHistory 对等） */
async function exportHistoryZip() {
  try {
    const r = await fetch(workspaceUrl('/api/history/export'));
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new Error(j.error || `HTTP ${r.status}`);
    }
    const blob = await r.blob();
    const cd = r.headers.get('content-disposition') || '';
    const m = /filename="?([^";]+)"?/i.exec(cd);
    const name = m ? m[1] : `omni_data-${new Date().toISOString().slice(0, 10)}.zip`;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    notify(t('backup.exported'), 'success');
  } catch (e) {
    notify(t('backup.exportFailed', { msg: e?.message || String(e) }), 'error');
  }
}
async function importHistoryZip(file) {
  if (!file) return false;
  if (!window.confirm(t('backup.confirmImport'))) return false;
  try {
    const buf = await file.arrayBuffer();
    const r = await fetch(workspaceUrl('/api/history/import'), {
      method: 'POST',
      headers: { 'content-type': 'application/zip' },
      body: buf,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    notify(t('backup.imported', { n: j.imported ?? 0 }), 'success');
    state.historyCache = null;
    await refreshSessions().catch(() => {});
    if (state.session && !state.sessions.some((s) => s.id === state.session)) await newSession();
    return true;
  } catch (e) {
    notify(t('backup.importFailed', { msg: e?.message || String(e) }), 'error');
    return false;
  }
}

/** 设置 · 关于工具 chips（输入区 pill 同族外观 + 计数，替代逗号分隔纯文本） */
function renderAboutTools(tools) {
  const box = $('#about-tools');
  const count = $('#about-tools-count');
  const list = Array.isArray(tools) ? tools : [];
  if (box) {
    box.innerHTML = '';
    list.forEach((name) => box.appendChild(el('span', 'tool-chip', String(name))));
  }
  if (count) count.textContent = t('settings.toolsCount', { n: list.length });
}
$('#about-copy-version').addEventListener('click', () => copyText($('#about-version').textContent || ''));
$('#about-copy-server').addEventListener('click', () => copyText($('#about-server').textContent || ''));
/* 关于 → 账号：仅在启用账号密码认证时显示，退出后回到登录页 */
(async () => {
  try {
    const r = await fetch('/api/auth/me');
    if (!r.ok) return;
    const me = await r.json();
    const row = $('#row-account');
    const user = $('#about-auth-user');
    if (row) row.classList.remove('hidden');
    if (user) user.textContent = me.user + (me.method === 'password' ? ' · 密码登录' : ' · 令牌');
  } catch {
    /* 未启用认证 */
  }
})();
$('#btn-logout')?.addEventListener('click', async () => {
  try {
    await fetch('/api/auth/logout', { method: 'POST' });
  } catch {
    /* 忽略网络错误，仍然回到登录页 */
  }
  location.replace(workspacePrefix + '/');
});
/* 关于 → 语言行：跳转到通用面板（与通用语言分段同一落点） */
{
  const gotoLang = $('#about-goto-lang');
  if (gotoLang) {
    gotoLang.addEventListener('click', () => activateSettingsPane('general'));
    gotoLang.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateSettingsPane('general'); }
    });
  }
}
/** 打开权限面板（composer 内联 pop） */
function openPermissionPop() {
  closeCmdPanel();
  renderPermissionPop();
  $('#permission-pop').classList.remove('hidden');
  $('#model-pop').classList.add('hidden');
}
/** 会话切换面板：带过滤预填（/session <关键词> 多命中/未命中时用） */
function openSessionSwitchWithFilter(q) {
  openSessionSwitch();
  const inp = $('#sw-search');
  if (inp) {
    inp.value = q || '';
    swFilter = q || '';
    swSelIdx = 0;
    scheduleSwFileSearch();
    renderSessionSwitch();
    inp.focus();
  }
}
/** 后端联动型命令：走 /api/command，但渲染为通知 + 状态刷新，不弹 cmd-panel。
 * 适用于 /plan /permission<档位> /model<名> /variants<级别> /clear ——执行结果直接落到 UI 控件上。 */
async function runBackendLinked(cmd) {
  try {
    const result = await api('/api/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: cmd, sessionId: state.session, background: true }),
    });
    closeCmdPanel();
    const lines = Array.isArray(result.lines) ? result.lines : [];
    if (lines.length) notify(lines.join('\n'), 'success');
    await refreshStatus().catch(() => {});
    // 弹层若开着即时重绘（模型/权限切换后面板内的选中态同步）
    try {
      if (!$('#model-pop').classList.contains('hidden')) renderModelPop(state.status || {});
      if (!$('#permission-pop').classList.contains('hidden')) renderPermissionPop();
    } catch { /* 渲染失败不阻塞 */ }
    // /clear 靠 clear 事件清消息流；这里补刷侧栏标题（标题可能已变）与状态条
    if (parseSlash(cmd).base === '/clear') refreshSessions().catch(() => {});
  } catch (e) {
    notify(t('cmd.failed', { msg: e.message }), 'error');
  }
}

/** 加载服务端自定义命令目录（Markdown/config/可执行插件）并合并进 / 补全与命令面板 */
async function loadCustomCommandsCatalog() {
  try {
    const data = await api('/api/commands');
    const list = Array.isArray(data?.commands) ? data.commands : [];
    for (const cmd of list) {
      const name = '/' + cmd.name;
      if (!cmd.name || SLASH_COMMANDS.some((c) => c.name === name)) continue;
      const desc = cmd.description || t('cmd.custom');
      SLASH_COMMANDS.push({ name, desc });
      if (!SHORTCUT_FEATURES.some((f) => f.id === 'cmd:' + name)) {
        SHORTCUT_FEATURES.push({ id: 'cmd:' + name, group: 'commands', label: name, desc, defaultCombo: null, run: () => runSlashCommand(name + ' ') });
      }
    }
  } catch { /* 无自定义命令或后端不可用 */ }
}

async function runSlashCommand(cmd) {
  const { base, arg } = parseSlash(cmd);
  // —— 1. 纯前端 UI 命令（不经过后端） ——
  // 剪贴板/工作目录/停止是浏览器本地能力，绝不能被转发到服务端执行。
  if (base === '/copy') {
    closeCmdPanel();
    if (!document.querySelector('#messages .msg.assistant')) {
      notify(t('palette.noReply'), 'info');
      return;
    }
    copyLastReply();
    return;
  }
  if (base === '/pwd') {
    closeCmdPanel();
    const cwd = state.status?.cwd || '';
    if (!cwd) { notify(t('palette.noCwd'), 'info'); return; }
    openCmdPanel([cwd]);
    return;
  }
  if (base === '/stop') {
    closeCmdPanel();
    if (sessionRunning()) {
      cancelCurrentRun();
      notify(t('palette.stopped'), 'info');
    } else {
      notify(t('palette.noRunning'), 'info');
    }
    return;
  }
  // /model、/variants、/context 无参数 → 打开输入区的模型选择面板（模型下拉 +
  // 思考级别滑条 + 上下文窗口滑条，面板即覆盖三者的切换能力）
  if ((base === '/model' || base === '/variants' || base === '/context') && !arg) {
    closeCmdPanel();
    openModelPop();
    return;
  }
  if (base === '/thinking') {
    // 前端切换：展开/收起全部思考模块（不控制后端事件广播）
    state.thinkingCollapsed = !state.thinkingCollapsed;
    document.querySelectorAll('.thinking').forEach((box) => {
      const head = box.querySelector('.th-head');
      const body = box.querySelector('.th-body');
      if (!head || !body) return;
      body.classList.toggle('hidden', state.thinkingCollapsed);
      head.classList.toggle('collapsed', state.thinkingCollapsed);
      // 构造 block 对象用于 updateThinkingHead
      const b = { _chars: body.textContent?.length || 0, _startTime: 0, _durMs: 0 };
      // 从 DOM dataset 取 startTime
      const startTime = parseInt(box.dataset.startTime || '0');
      if (startTime) b._startTime = startTime;
      if (!box.classList.contains('running')) b._durMs = parseInt(box.dataset.durMs || '0');
      updateThinkingHead(b, head, box);
    });
    return;
  }
  // /permission 无参数 → 打开权限面板（composer 内联 pop，与胶囊按钮同款）
  if (base === '/permission' && !arg) {
    openPermissionPop();
    return;
  }
  // /plan → 直接切换计划开关（与 composer 计划 toggle 同链路，不弹面板）
  if (base === '/plan') {
    closeCmdPanel();
    try { togglePlanMode(); } catch { /* toggle 内部已处理 */ }
    notify(state.planMode ? '已进入计划模式（只读调研，不会修改文件；/plan 退出）。' : '已退出计划模式（可正常修改文件/执行命令）。', 'success');
    return;
  }
  // /settings → 打开设置面板（支持 /settings <面板名> 直达）；help|models 走后端执行面板展示
  if (base === '/settings') {
    const sub = arg.split(/\s+/)[0].toLowerCase();
    if (sub !== 'help' && sub !== 'models') {
      closeCmdPanel();
      openSettingsPane(arg);
      return;
    }
  }
  // /rewind 无参数 → 打开检查点面板；带参数 → 直接调 REST 回滚（与面板同接口，三模式）
  if (base === '/rewind') {
    if (!state.session) { notify(t('session.new'), 'info'); return; }
    if (!arg) { closeCmdPanel(); openRewindModal(state.session); return; }
    const toks = arg.split(/\s+/).filter(Boolean);
    const n = Number(toks[0]);
    if (!Number.isInteger(n)) { notify('用法：/rewind <序号> [--code|--chat|--both]（无参数打开检查点面板）', 'error'); return; }
    let mode = 'code';
    for (const tk of toks.slice(1)) {
      const v = tk.toLowerCase();
      if (v === '--chat' || v === '--conversation' || v === 'chat' || v === 'both' || v === '--both') mode = v.includes('both') || v === 'both' ? 'both' : 'chat';
      else if (v === '--code' || v === 'code') mode = 'code';
      else if (v === '--yes' || v === '-y') continue;
      else { notify(`未知参数 ${tk}（用法：/rewind <序号> [--code|--chat|--both]）`, 'error'); return; }
    }
    if (!(await uiConfirm(t('rewind.confirm', { index: n, mode: rewindModeLabelWeb(mode) })))) return;
    try {
      const r = await api(`/api/sessions/${state.session}/rewind`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ index: n, mode }),
      });
      if (mode === 'chat' || mode === 'both') {
        state.historyCache = null;
        await renderSessionHistory(state.session);
        refreshSessions().catch(() => {});
      }
      const cnt = Array.isArray(r.results) ? r.results.length : '';
      notify(cnt === '' ? `已回滚到检查点 #${n}` : t('rewind.done', { index: n, mode: rewindModeLabelWeb(mode), n: cnt }), 'success');
    } catch (e) { notify(t('rewind.failed', { msg: e.message }), 'error'); }
    return;
  }
  // /tasks 无参数 → 打开子代理任务中心面板（Agent View）；带参数（show/resume/stop）走后端文本命令
  if (base === '/tasks') {
    if (!arg) { closeCmdPanel(); openTasksModal(); return; }
  }
  // /notifications → 通知中心（分类/未读）；read/clear 直接操作
  if (base === '/notifications') {
    closeCmdPanel();
    const arg = String(arg || '').trim().toLowerCase();
    if (arg === 'read' || arg === 'read-all') {
      const n = markAllNotificationsRead();
      notify(t('notif.allRead', { n }), 'success');
      return;
    }
    if (arg === 'clear') {
      clearReadNotifications();
      notify(t('notif.cleared'), 'success');
      return;
    }
    openNotificationsModal(arg || 'all');
    return;
  }
  // /automations 或 /automation → 定时自动化面板
  if (base === '/automations' || base === '/automation') {
    closeCmdPanel();
    openAutomationsModal();
    return;
  }
  // /worktree 或 /worktrees → 托管 worktree 面板
  if (base === '/worktree' || base === '/worktrees') {
    closeCmdPanel();
    openWorktreesModal();
    return;
  }
  // /fork 无参数 → 打开分叉对话框；带参数 → 直接调 REST 分叉（与对话框同接口）
  if (base === '/fork') {
    if (!state.session) { notify(t('session.new'), 'info'); return; }
    if (!arg) { closeCmdPanel(); openForkDialog({ id: state.session }); return; }
    const n = Number(arg.split(/\s+/)[0]);
    if (!Number.isInteger(n) || n < 1) { notify(t('fork.invalid', { max: '?' }), 'error'); return; }
    try {
      await api(`/api/sessions/${state.session}/fork`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ n }),
      });
      await refreshSessions().catch(() => {});
      notify('已分叉新会话（侧栏可见）', 'success');
    } catch (e) { notify(t('err.fork', { msg: e.message }), 'error'); }
    return;
  }
  // /export → 导出选项面板（OpenCode session.export 对等：格式/位置/思考/工具/脱敏）
  if (base === '/export') {
    if (!state.session) { notify(t('session.new'), 'info'); return; }
    closeCmdPanel();
    openExportDialog(state.session);
    return;
  }
  // /rename → 走 REST 重命名（广播 title 事件，侧栏/标题即时更新；无参数弹窗输入）
  if (base === '/rename') {
    if (!state.session) { notify(t('session.new'), 'info'); return; }
    let title = arg;
    if (!title) {
      const raw = await uiPrompt(t('session.titlePrompt'), $('#chat-title').textContent || '');
      if (raw === null) return;
      title = raw.trim();
      if (!title) return;
    }
    try {
      await api(`/api/sessions/${state.session}/rename`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      // SSE title 事件会更新标题；这里乐观更新避免等待往返
      $('#chat-title').textContent = title;
      const live = state.sessions.find((x) => x.id === state.session);
      if (live) live.title = title;
      renderSessionList();
      notify(t('notify.saved'), 'success');
    } catch (e) { notify(t('err.rename', { msg: e.message }), 'error'); }
    return;
  }
  // /session /resume → 会话切换面板（无参数/all 打开面板，有参数本地匹配直达）
  if (base === '/session' || base === '/resume') {
    if (!arg || arg === 'all' || arg === 'list') { closeCmdPanel(); openSessionSwitch(); return; }
    const key = arg.split(/\s+/)[0].toLowerCase();
    const matches = (state.sessions || []).filter((s) =>
      (s.id || '').toLowerCase().startsWith(key) ||
      (s.id || '').toLowerCase() === key ||
      (s.title || '').toLowerCase().includes(key)
    );
    closeCmdPanel();
    if (matches.length === 1) { pickSession(matches[0]); return; }
    if (matches.length > 1) { openSessionSwitchWithFilter(arg.split(/\s+/)[0]); notify(`找到 ${matches.length} 个匹配，已打开切换面板`, 'info'); return; }
    // 本地无命中：尝试按完整 id 直接加载（磁盘会话可能尚未进列表），失败则打开面板
    try { await selectSession(arg.split(/\s+/)[0]); }
    catch { openSessionSwitchWithFilter(arg.split(/\s+/)[0]); notify(`会话「${arg.split(/\s+/)[0]}」不存在，已打开切换面板`, 'error'); }
    return;
  }
  // /new → 新会话（草稿态，与「新会话」按钮一致：不立即落盘，首条消息发出时建文件；
  // 旧会话保留在列表；TUI/CLI 的 /new 立建文件是终端语义，Web 侧沿用草稿惯例）
  if (base === '/new') {
    closeCmdPanel();
    await newSession();
    notify(t('session.newStarted'), 'success');
    return;
  }
  // —— 2. 后端联动型（走后端，但渲染为通知+UI 刷新，不弹面板） ——
  // /plan 已在上节直连 toggle；这里处理带参切换类与 /clear
  if (base === '/permission' && arg) { await runBackendLinked(cmd); return; }
  if (base === '/clear') { await runBackendLinked(cmd); return; }
  if (base === '/model' && arg) {
    const sub = arg.split(/\s+/)[0];
    // add/fetch 走后端复杂流程（拉取网关清单/持久化），保留面板展示
    if (sub !== 'add' && sub !== 'fetch') { await runBackendLinked(cmd); return; }
  }
  if (base === '/variants' && arg) { await runBackendLinked(cmd); return; }
  if (base === '/context' && arg) { await runBackendLinked(cmd); return; }
  // 显示加载状态
  openCmdPanel([]);
  $('#cmd-panel-body').innerHTML = '';
  const loader = el('div', 'cmd-empty');
  loader.innerHTML = '<span class="spin">' + SPIN[spinIdx % SPIN.length] + '</span> ' + t('cmd.loading');
  $('#cmd-panel-body').appendChild(loader);
  // 发送到后端执行
  try {
    const result = await api('/api/command', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: cmd, sessionId: state.session, background: true }),
    });
    if (typeof result.prompt === 'string' && result.prompt) {
      closeCmdPanel();
      state._sending = true;
      void doSend(result.prompt);
      return;
    }
    if (result.lines && result.lines.length > 0) {
      // 富文本命令：/diff 走 diff 着色视图，/review /btw 与 /agents 走 markdown 渲染
      const fmt = base === '/diff' ? 'diff' : base === '/review' || base === '/agents' || base === '/btw' ? 'markdown' : undefined;
      openCmdPanel(result.lines, fmt);
    } else {
      openCmdPanel([t('cmd.executed')]);
    }
    // 某些命令改变了状态/会话列表/当前消息，按类刷新界面（执行结果要"落到界面上"）
    const c = cmd.trim();
    // ① 改运行时状态（模型/权限/计划/思考级别/上下文统计等）→ 刷新状态条
    //    （/clear 靠 clear 事件清消息流，此处再刷状态条清底部 context/缓存统计）
    const statusCmds = ['/plan', '/permission', '/variants', '/model', '/thinking', '/preset', '/clear', '/context', '/settings', '/auto'];
    if (statusCmds.some((x) => c === x || c.startsWith(x + ' '))) {
      refreshStatus().catch(() => {});
    }
    // ② 改会话列表/侧栏（新建/删除/改名/分叉/记忆/跨会话消息落盘）→ 刷新侧栏
    const sessionCmds = ['/rename', '/session', '/resume', '/new', '/fork', '/pin', '/archive', '/unarchive', '/init', '/skill add', '/memory-apply', '/send'];
    if (sessionCmds.some((x) => c === x || c.startsWith(x + ' '))) {
      refreshSessions().catch(() => {});
    }
    // ③ /compact 折叠了当前会话旧消息为摘要 → 空闲时整段重拉历史让结果落到消息流
    //    （运行中不重拉避免打断实时流；/undo /redo /rewind 只改工作区文件与 system 消息，
    //     system 不渲染故无需重拉；/clear 已有 clear 事件清空）
    if (c === '/compact' && state.session && !sessionRunning()) {
      renderSessionHistory(state.session).catch(() => {});
    }
    // ④ MCP 工具链变化 → 状态栏工具数刷新（status 里含 tools）
    const mcpCmds = ['/mcp add', '/mcp remove', '/mcp login', '/mcp reconnect', '/mcp install'];
    if (mcpCmds.some((x) => c.startsWith(x))) {
      refreshStatus().catch(() => {});
      refreshSessions().catch(() => {});
    }
    // /session <id> 或 /resume <id>：直接加载会话
    if (state.session && (c.startsWith('/session ') || c.startsWith('/resume ')) && !c.includes('all') && !c.includes('list')) {
      const arg = c.split(/\s+/)[1];
      if (arg) selectSession(arg).catch(() => {});
    }
  } catch (e) {
    openCmdPanel([t('cmd.failed', { msg: e.message })]);
  }
}

/* ================= 快捷键系统（Doc/specs/keyboard-shortcuts-spec.md） =================
 * 注册表驱动：⌘/ 速查表、设置-快捷键 pane、冲突检测、localStorage 持久化、
 * 全局分发全部由 SHORTCUT_FEATURES 派生——新增功能只需加一行。
 * 键位约定：跟随 DeepSeek Harness (dsh)——macOS ⌘ / 其它平台 Ctrl（平台中立 'Meta'）；
 * 组合键在输入框聚焦时也生效（D9），裸键（/、⇧Tab）仅焦点不在编辑区时触发。
 */

/* ==== shortcuts-pure-start ====（纯函数块，供探针单测，勿引用 DOM） */
const SHORTCUTS_STORAGE_KEY = 'omni-web-shortcuts-v1';
const GROUP_IDS = ['sessions', 'view', 'clipboard', 'model', 'permission', 'system', 'commands'];
const PERM_ORDER = ['read', 'ask', 'safe', 'full'];

/** 组合键解析：'Meta+Shift+M' → { mods:Set(['Meta','Shift']), key:'m' }；非法返回 null */
function parseCombo(str) {
  if (!str || typeof str !== 'string') return null;
  const parts = String(str).split('+');
  if (parts.length < 1) return null;
  const key = parts.pop().toLowerCase();
  if (!key) return null;
  return { mods: new Set(parts), key };
}
/** 标点键（长度 1 的非字母数字、非空格）：用于 ⇧ 上档布局归一化 */
function isPunctKey(key) {
  return key.length === 1 && !/[a-z0-9]/.test(key) && key !== ' ';
}
/** 事件 → 键名（布局无关：标点走 e.code 映射，字母小写化） */
function keyNameFromEvent(e) {
  if (e.key === ' ') return 'Space';
  if (e.key.length === 1 && e.code && e.code.startsWith('Key')) return e.key.toLowerCase();
  if (e.key.length === 1 && /^[0-9]$/.test(e.key)) return e.key;
  if (e.key.length === 1) {
    const codeMap = { Slash: '/', Period: '.', Comma: ',', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', Minus: '-', Equal: '=', Backquote: '`' };
    if (e.code && codeMap[e.code]) return codeMap[e.code];
    return e.key.toLowerCase();
  }
  return e.key;
}
/** 事件 → 候选组合键列表（⌘ 与 Ctrl 平台中立为 'Meta'；标点键需 Shift 的布局去掉 Shift 再给一个变体） */
function comboVariants(e) {
  const mods = [];
  if (e.metaKey || e.ctrlKey) mods.push('Meta');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  const key = keyNameFromEvent(e);
  const primary = [...mods, key].join('+');
  const alt = mods.includes('Shift') && isPunctKey(key) ? mods.filter((m) => m !== 'Shift').concat(key).join('+') : null;
  return alt ? [primary, alt] : [primary];
}
function isModifierOnly(e) { return ['Meta', 'Control', 'Shift', 'Alt'].includes(e.key); }
function isEditableTarget(el) {
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}
/** 组合键结构相等（parseCombo 已小写化 key，'Meta+n' ≡ 'Meta+N'） */
function combosEqual(a, b) {
  if (a === b) return true;
  const pa = parseCombo(a);
  const pb = parseCombo(b);
  if (!pa || !pb) return false;
  if (pa.key !== pb.key || pa.mods.size !== pb.mods.size) return false;
  for (const m of pa.mods) if (!pb.mods.has(m)) return false;
  return true;
}
/** 组合键展示：macOS ⌘/⌥/⇧，其它平台 Ctrl/Alt/Shift */
function formatCombo(str) {
  if (!str) return '';
  const p = parseCombo(str);
  if (!p) return str;
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');
  const modLabels = { Meta: isMac ? '⌘' : 'Ctrl', Alt: isMac ? '⌥' : 'Alt', Shift: isMac ? '⇧' : 'Shift' };
  const keyLabel = p.key === ' ' ? 'Space'
    : p.key === 'arrowup' ? '↑' : p.key === 'arrowdown' ? '↓'
    : p.key === 'arrowleft' ? '←' : p.key === 'arrowright' ? '→'
    : p.key === 'tab' ? 'Tab' : p.key === 'enter' ? 'Enter' : p.key === 'escape' ? 'Esc'
    : p.key.length === 1 ? p.key.toUpperCase() : p.key;
  const parts = [...p.mods].map((m) => modLabels[m] || m).concat(keyLabel);
  return parts.join(isMac ? '' : '+');
}
/** localStorage 覆盖：{ [featureId]: combo | null }；缺省 = 用默认键；null = 禁用 */
function getShortcutOverrides(localStore) {
  try { return JSON.parse((localStore || localStorage).getItem(SHORTCUTS_STORAGE_KEY) || '{}') || {}; } catch { return {}; }
}
function setShortcutOverride(localStore, id, combo) {
  const o = getShortcutOverrides(localStore);
  if (combo === undefined) delete o[id];
  else o[id] = combo;
  try { (localStore || localStorage).setItem(SHORTCUTS_STORAGE_KEY, JSON.stringify(o)); } catch { /* 隐私模式等场景忽略 */ }
}
function getBinding(f, localStore) {
  const o = getShortcutOverrides(localStore);
  return Object.prototype.hasOwnProperty.call(o, f.id) ? o[f.id] : (f.defaultCombo || null);
}
/** 分发匹配：返回命中的 feature（含裸键编辑态过滤），无命中返回 null */
function matchShortcut(features, bindingOf, combo, editable) {
  for (const f of features) {
    const bind = bindingOf(f);
    if (!bind) continue;
    const hasMod = /(^|\+)Meta/.test(bind);
    if (!hasMod && editable) continue; // 裸键在输入框聚焦时不抢焦点（D9）
    if (editable && (combosEqual(bind, 'Meta+ArrowUp') || combosEqual(bind, 'Meta+ArrowDown'))) continue; // 保留输入框原生 ⌘↑/⌘↓ 跳转
    if (combosEqual(combo, bind)) return f;
  }
  return null;
}
/** 冲突检测：其它已启用绑定里是否有同一组合键 */
function findShortcutClash(features, bindingOf, excludeId, combo) {
  for (const f of features) {
    if (f.id === excludeId) continue;
    if (combosEqual(bindingOf(f), combo)) return f;
  }
  return null;
}
/**
 * 速查表搜索匹配（纯函数）：功能 id / 分组 / 绑定键 + 调用方提供的可搜索文本
 * （featureLabel + featureDesc + 分组名，即 i18n 化的展示文案）任一处包含全部查询词。
 * 多词 AND（空格分隔）；空查询全部命中。
 */
function cheatsheetMatches(f, q, hayExtra) {
  if (!q) return true;
  const raw = getBinding(f) || '';
  // 原始绑定（Meta+K）+ 渲染键位（⌘K / Ctrl+K）都进搜索文本——两种输入习惯都能命中
  const hay = [f.id, f.group, raw, formatCombo(raw), hayExtra || ''].join(' ').toLowerCase();
  return q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}
/* ==== shortcuts-pure-end ==== */

const SHORTCUT_FEATURES = [
  { id: 'newSession', group: 'sessions', labelKey: 'shortcut.newSession', descKey: 'shortcut.newSessionDesc', defaultCombo: 'Meta+N', run: () => newSession().catch((e) => console.error(e)) },
  { id: 'sessionSwitch', group: 'sessions', labelKey: 'shortcut.sessionSwitch', descKey: 'shortcut.sessionSwitchDesc', defaultCombo: 'Meta+K', run: toggleSessionSwitch },
  { id: 'sessionActions', group: 'sessions', labelKey: 'shortcut.sessionActions', descKey: 'shortcut.sessionActionsDesc', defaultCombo: 'Meta+Shift+A', run: () => openSessionActionsMenu(state.session) },
  { id: 'stopTask', group: 'sessions', labelKey: 'shortcut.stopTask', descKey: 'shortcut.stopTaskDesc', defaultCombo: 'Meta+.', run: () => { if (sessionRunning()) cancelCurrentRun(); } },
  { id: 'toggleSidebar', group: 'view', labelKey: 'shortcut.toggleSidebar', descKey: 'shortcut.toggleSidebarDesc', defaultCombo: 'Meta+B', run: toggleSidebar },
  { id: 'focusSearch', group: 'view', labelKey: 'shortcut.focusSearch', descKey: 'shortcut.focusSearchDesc', defaultCombo: '/', run: focusSessionSearch },
  { id: 'cycleTheme', group: 'view', labelKey: 'shortcut.cycleTheme', descKey: 'shortcut.cycleThemeDesc', defaultCombo: 'Meta+Shift+L', run: cycleTheme },
  { id: 'fullscreen', group: 'view', labelKey: 'shortcut.fullscreen', descKey: 'shortcut.fullscreenDesc', defaultCombo: 'Meta+Shift+F', run: toggleFullscreen },
  { id: 'scrollTop', group: 'view', labelKey: 'shortcut.scrollTop', descKey: 'shortcut.scrollTopDesc', defaultCombo: 'Meta+ArrowUp', run: () => scrollMessages('top') },
  { id: 'scrollBottom', group: 'view', labelKey: 'shortcut.scrollBottom', descKey: 'shortcut.scrollBottomDesc', defaultCombo: 'Meta+ArrowDown', run: () => scrollMessages('bottom') },
  { id: 'copyLastReply', group: 'clipboard', labelKey: 'shortcut.copyLastReply', descKey: 'shortcut.copyLastReplyDesc', defaultCombo: 'Meta+Shift+M', run: copyLastReply },
  { id: 'copyTitle', group: 'clipboard', labelKey: 'shortcut.copyTitle', descKey: 'shortcut.copyTitleDesc', defaultCombo: 'Meta+Shift+Y', run: copySessionTitle },
  { id: 'copyId', group: 'clipboard', labelKey: 'shortcut.copyId', descKey: 'shortcut.copyIdDesc', defaultCombo: 'Meta+Shift+U', run: copySessionId },
  { id: 'openModelPanel', group: 'model', labelKey: 'shortcut.openModelPanel', descKey: 'shortcut.openModelPanelDesc', defaultCombo: 'Meta+M', run: toggleModelPop },
  { id: 'cyclePermission', group: 'permission', labelKey: 'shortcut.cyclePermission', descKey: 'shortcut.cyclePermissionDesc', defaultCombo: 'Shift+Tab', run: cyclePermission },
  { id: 'openSettings', group: 'system', labelKey: 'shortcut.openSettings', descKey: 'shortcut.openSettingsDesc', defaultCombo: 'Meta+,', run: openSettings },
  { id: 'cheatsheet', group: 'system', labelKey: 'shortcut.cheatsheet', descKey: 'shortcut.cheatsheetDesc', defaultCombo: 'Meta+/', run: toggleCheatsheet },
  { id: 'planMode', group: 'system', labelKey: 'shortcut.planMode', descKey: 'shortcut.planModeDesc', defaultCombo: 'Meta+Shift+P', run: togglePlanMode },
];
// 命令组：30+ 斜杠命令默认不绑键，可在 设置 → 快捷键 录制绑定（D16）
SLASH_COMMANDS.forEach((c) => {
  SHORTCUT_FEATURES.push({ id: 'cmd:' + c.name, group: 'commands', label: c.name, desc: c.desc, defaultCombo: null, run: () => runSlashCommand(c.name + ' ') });
});

function featureLabel(f) { return f.label || (f.labelKey ? t(f.labelKey) : f.id); }
function featureDesc(f) { return f.desc || (f.descKey ? t(f.descKey) : ''); }

/* —— run() 实现 —— */
const isMobileWidth = () => window.matchMedia('(max-width: 760px)').matches;
const isTabletWidth = () => window.matchMedia('(max-width: 1024px) and (min-width: 761px)').matches;
function toggleModelPop() {
  const pop = $('#model-pop');
  if (!pop) return;
  if (pop.classList.contains('hidden')) openModelPop();
  else closeModelPop();
}
function toggleSidebar() {
  const app = $('#app');
  if (isMobileWidth() || isTabletWidth()) {
    app.classList.remove('sidebar-collapsed');
    app.classList.toggle('sidebar-open');
    return;
  }
  app.classList.toggle('sidebar-collapsed');
}
function focusSessionSearch() {
  const app = $('#app');
  if (isMobileWidth() || isTabletWidth()) {
    app.classList.remove('sidebar-collapsed');
    app.classList.add('sidebar-open');
    setTimeout(() => $('#session-search').focus(), 80);
    return;
  }
  // 收起态下搜索框不可见：先展开侧栏再聚焦（与点击搜索图标同语义）
  if (app.classList.contains('sidebar-collapsed')) app.classList.remove('sidebar-collapsed');
  $('#session-search').focus();
}
function cyclePermission() {
  const cur = state.status?.permission || 'safe';
  const next = PERM_ORDER[(PERM_ORDER.indexOf(cur) + 1) % PERM_ORDER.length] || 'read';
  const label = t(permMeta(next)[0]);
  applySettings({ permission: next })
    .then(() => notify(`${t('composer.permission')}: ${label}`, 'info'))
    .catch((err) => notify(t('err.settings', { msg: err.message }), 'error'));
}
function cycleTheme() {
  const cur = getStoredTheme() || state.status?.webTheme || 'system';
  const order = ['light', 'dark', 'system'];
  const next = order[(order.indexOf(cur) + 1) % order.length] || 'light';
  applyTheme(next, state.themeName);
  storeTheme(next);
  api('/api/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ webTheme: next }),
  }).catch((err) => {
    applyTheme(cur, state.themeName);
    storeTheme(cur);
    notify(t('err.settings', { msg: err.message }), 'error');
  });
}
function togglePlanMode() {
  const prev = state.planMode;
  const next = !prev;
  state.planMode = next;
  $('#plan-mode').checked = next;
  const sp = $('#set-plan');
  if (sp) sp.checked = next;
  updateComposer();
  applySettings({ planMode: next }).catch((err) => {
    state.planMode = prev;
    $('#plan-mode').checked = prev;
    const sp2 = $('#set-plan');
    if (sp2) sp2.checked = prev;
    updateComposer();
    notify(t('err.settings', { msg: err.message }), 'error');
  });
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen().catch(() => {});
}
function scrollMessages(dir) {
  const sb = _scrollBody();
  if (!sb) return;
  if (dir === 'top') {
    state.autoFollow = false;
    cancelProgrammaticScroll();
    sb.scrollTop = 0;
  } else {
    state.autoFollow = true;
    sb.scrollTop = sb.scrollHeight;
  }
  updateScrollBottomBtn();
}
function copyText(text) {
  if (!text) return;
  // ① 同步 execCommand 路径（点击 handler 内有用户手势上下文，不依赖窗口焦点——
  //    writeText 在文档未聚焦时抛 NotAllowedError 且不可恢复，这里优先保证成功）
  const ta = el('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch (e) { /* ignore */ }
  ta.remove();
  if (ok) { notify(t('notify.copied'), 'success'); return; }
  // ② execCommand 不可用/失败 → 异步 Clipboard API（async 上下文已失手势，可能被拒）
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text)
      .then(() => notify(t('notify.copied'), 'success'))
      .catch(() => notify(t('notify.copyFailed'), 'error'));
    return;
  }
  // ③ 两条路都不通：至少给用户反馈
  notify(t('notify.copyFailed'), 'error');
}

/* 右上角通知（Alert notification）：所有瞬时提示统一入口。
 * type：info（默认）/ success（成功）/ error（错误）；自动消失（错误 4.5s，其余 2.6s），
 * 悬停暂停计时，可点击 ✕ 关闭；同屏最多叠 4 条，超过先移除最旧的。 */
function notify(msg, type = 'info') {
  if (!msg) return;
  let box = $('#notifications');
  if (!box) {
    box = el('div', 'notifications');
    box.id = 'notifications';
    document.body.appendChild(box);
  }
  while (box.children.length >= 4) box.removeChild(box.firstChild);
  const n = el('div', 'notify ' + type);
  const icon = el('span', 'notify-icon');
  icon.textContent = type === 'error' ? '✕' : type === 'success' ? '✓' : 'ℹ';
  const text = el('span', 'notify-text');
  text.textContent = msg;
  const close = el('button', 'notify-close', '✕');
  close.type = 'button';
  close.title = t('modal.close');
  close.addEventListener('click', () => dismiss(n));
  n.appendChild(icon); n.appendChild(text); n.appendChild(close);
  box.appendChild(n);
  // rAF + setTimeout 双保险：rAF 不触发（headless/后台标签页）时也能在下一帧加 show 类
  requestAnimationFrame(() => { setTimeout(() => n.classList.add('show'), 0); });
  let timer = setTimeout(() => dismiss(n), type === 'error' ? 4500 : 2600);
  // 悬停暂停自动消失
  n.addEventListener('mouseenter', () => clearTimeout(timer));
  n.addEventListener('mouseleave', () => { timer = setTimeout(() => dismiss(n), type === 'error' ? 4500 : 2600); });
}
function dismiss(n) {
  if (!n || n.dataset.gone) return;
  n.dataset.gone = '1';
  n.classList.remove('show');
  n.classList.add('hide');
  setTimeout(() => n.remove(), 200);
}

/* ---------------- 通知中心（分类 / 未读；OpenCode attention / session-tabs unread 对等） ----------------
 * 事件来源：run.end(completed)=done、error=error、approval.request=permission、
 * ask.request=question、subagent.background=subagent/error。非当前会话或页面隐藏时记为未读；
 * 侧栏铃铛显示未读数量、会话行显示分类图标；弹窗支持分类过滤、点击跳转并已读、全部已读、清除已读。 */
const NOTIF_STORAGE_KEY = 'omni-web-notifications';
const NOTIF_ICONS = { permission: '⚠', question: '?', done: '✓', error: '✕', subagent: '↳', info: '•' };
const NOTIF_CATEGORIES = ['all', 'permission', 'question', 'done', 'error', 'subagent', 'info'];

function notifCategoryLabel(cat) {
  return t(`notif.cat.${cat}`);
}
function notificationUnreadCount() {
  return state.notifications.filter((n) => !n.read).length;
}
let notificationSyncQueue = Promise.resolve();
function queueNotificationSync(task) {
  notificationSyncQueue = notificationSyncQueue.then(task, task).catch(() => {});
  return notificationSyncQueue;
}
/* ---------------- 系统级桌面通知（浏览器 Notification API；后台标签页/最小化时提醒） ---------------- */
const SYSTEM_NOTIFY_KEY = 'omni-web-system-notify';
const systemNotifiedKeys = new Set();
function loadSystemNotifyPref() {
  try { state.systemNotifications = localStorage.getItem(SYSTEM_NOTIFY_KEY) === '1'; } catch { state.systemNotifications = false; }
  updateSystemNotifyCheckbox();
}
function systemNotificationSupported() {
  return typeof window !== 'undefined' && typeof window.Notification === 'function';
}
function systemNotificationPermission() {
  try { return systemNotificationSupported() && typeof window.Notification.permission === 'string' ? window.Notification.permission : 'unsupported'; }
  catch { return 'unsupported'; }
}
function updateSystemNotifyCheckbox() {
  const cb = $('#set-system-notifications');
  if (cb) cb.checked = state.systemNotifications === true;
}
function shouldSystemNotify(item) {
  if (!state.systemNotifications || !item || item.read === true) return false;
  if (!systemNotificationSupported() || systemNotificationPermission() !== 'granted') return false;
  const background = document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus());
  return background === true;
}
/** 触发系统通知（按 key 幂等；点击聚焦窗口/打开会话并标读；后台且已授权时才显示） */
function showSystemNotification(item) {
  if (!shouldSystemNotify(item)) return false;
  const dedupeKey = item.key || `${item.category || 'info'}:${item.ts || 0}:${item.text || ''}`;
  if (systemNotifiedKeys.has(dedupeKey)) return false;
  systemNotifiedKeys.add(dedupeKey);
  if (systemNotifiedKeys.size > 300) {
    const first = systemNotifiedKeys.values().next().value;
    if (first !== undefined) systemNotifiedKeys.delete(first);
  }
  try {
    const title = item.sessionTitle ? item.sessionTitle : 'Omni';
    const note = new window.Notification(title, { body: String(item.text || ''), tag: dedupeKey, silent: true });
    note.onclick = () => {
      try { window.focus(); } catch { /* ignore */ }
      const live = state.notifications.find((n) => (item.key && n.key === item.key) || (item.refId && n.refId === item.refId) || (item.id && n.id === item.id));
      if (live && item.sessionId) {
        if (state.session === item.sessionId) markNotificationRead(live.id);
        else openNotificationSession(item.sessionId);
      }
      try { note.close(); } catch { /* ignore */ }
    };
    return true;
  } catch {
    return false;
  }
}
function localizeServerNotification(n) {
  const params = n && n.notifParams && typeof n.notifParams === 'object' && !Array.isArray(n.notifParams) ? n.notifParams : undefined;
  let text = n && typeof n.text === 'string' ? n.text : '';
  if (n && typeof n.notifKey === 'string' && n.notifKey) {
    const localized = t(n.notifKey, params || {});
    if (localized && localized !== n.notifKey) text = localized;
  }
  return {
    id: Number.isFinite(n?.id) ? Number(n.id) : 0,
    category: NOTIF_CATEGORIES.includes(n?.category) && n.category !== 'all' ? n.category : 'info',
    sessionId: typeof n?.sessionId === 'string' && n.sessionId ? n.sessionId : null,
    sessionTitle: typeof n?.sessionTitle === 'string' ? n.sessionTitle : '',
    text: String(text || n?.text || ''),
    ts: Number.isFinite(n?.ts) ? Number(n.ts) : Date.now(),
    read: n?.read === true,
    ...(typeof n?.refId === 'string' && n.refId ? { refId: n.refId } : {}),
    ...(typeof n?.key === 'string' && n.key ? { key: n.key } : {}),
    ...(typeof n?.notifKey === 'string' && n.notifKey ? { notifKey: n.notifKey } : {}),
    ...(params ? { notifParams: params } : {}),
    serverSynced: true,
  };
}
function loadNotifications() {
  try {
    const raw = JSON.parse(localStorage.getItem(NOTIF_STORAGE_KEY) || '[]');
    if (Array.isArray(raw)) {
      state.notifications = raw
        .filter((n) => n && typeof n.text === 'string' && NOTIF_CATEGORIES.includes(n.category) && n.category !== 'all')
        .slice(0, 80)
        .map((n) => ({
          id: Number.isFinite(n.id) ? n.id : 0,
          category: n.category,
          sessionId: typeof n.sessionId === 'string' ? n.sessionId : null,
          sessionTitle: typeof n.sessionTitle === 'string' ? n.sessionTitle : '',
          text: n.text,
          ts: Number.isFinite(n.ts) ? n.ts : Date.now(),
          read: n.read === true,
          ...(typeof n.refId === 'string' ? { refId: n.refId } : {}),
          ...(typeof n.key === 'string' && n.key ? { key: n.key } : {}),
          ...(typeof n.notifKey === 'string' && n.notifKey ? { notifKey: n.notifKey } : {}),
          ...(n.notifParams && typeof n.notifParams === 'object' && !Array.isArray(n.notifParams) ? { notifParams: n.notifParams } : {}),
          serverSynced: n.serverSynced === true,
        }));
      state.notifSeq = state.notifications.reduce((m, n) => Math.max(m, n.id || 0), 0);
    }
  } catch { state.notifications = []; }
  renderNotificationBadge();
}
function saveNotifications() {
  try {
    localStorage.setItem(NOTIF_STORAGE_KEY, JSON.stringify(state.notifications.slice(0, 80)));
  } catch { /* quota/storage 不可用：仅内存保留 */ }
}
function renderNotificationBadge() {
  const badge = $('#notif-badge');
  const btn = $('#btn-notifications');
  const unread = notificationUnreadCount();
  if (badge) {
    badge.textContent = unread > 99 ? '99+' : String(unread);
    badge.classList.toggle('hidden', unread === 0);
  }
  if (btn) {
    btn.classList.toggle('has-unread', unread > 0);
    btn.title = unread > 0 ? `${t('notif.title')}（${t('notif.unread', { n: unread })}）` : t('notif.title');
  }
  // 任务栏/程序坞未读徽标（Electron 原生 app.setBadgeCount/setOverlayIcon 优先；浏览器回退 Badging API）
  try {
    if (desktop && typeof desktop.setBadge === 'function') {
      const p = desktop.setBadge(unread);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } else if (unread > 0 && typeof navigator !== 'undefined' && typeof navigator.setAppBadge === 'function') {
      const p = navigator.setAppBadge(unread);
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } else if (unread === 0 && typeof navigator !== 'undefined' && typeof navigator.clearAppBadge === 'function') {
      const p = navigator.clearAppBadge();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    }
  } catch { /* Badging 不可用 */ }
}
let notificationInitialSyncDone = false;
/** 合并服务端通知列表与本地 localStorage 状态：服务端条目权威（按 key/refId 匹配），保留未同步的本地条目 */
function mergeServerNotifications(serverList, opts = {}) {
  if (!Array.isArray(serverList)) return;
  const previous = Array.isArray(state.notifications) ? state.notifications.slice() : [];
  const server = serverList.map(localizeServerNotification).filter((n) => n.text || n.notifKey);
  const used = new Set();
  const findMatch = (sn) => {
    for (let i = 0; i < previous.length; i++) {
      if (used.has(i)) continue;
      const ln = previous[i];
      if (sn.key && ln.key && sn.key === ln.key) return i;
      if (sn.refId && ln.refId === sn.refId && sn.category === ln.category) return i;
      if (ln.serverSynced && Number(ln.id) === sn.id && ln.category === sn.category) return i;
    }
    return -1;
  };
  const merged = [];
  const newlyArrived = [];
  for (const sn of server) {
    const i = findMatch(sn);
    if (i >= 0) {
      used.add(i);
      const ln = previous[i];
      merged.push({ ...ln, ...sn, id: sn.id, read: sn.read || ln.read === true, serverSynced: true });
    } else {
      merged.push(sn);
      if (!sn.read) newlyArrived.push(sn);
    }
  }
  for (let i = 0; i < previous.length; i++) {
    if (used.has(i)) continue;
    const ln = previous[i];
    if (ln.serverSynced === true) continue; // 服务端已清除/删除的已同步条目
    merged.push(ln);
  }
  merged.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  state.notifications = merged.slice(0, 80);
  state.notifSeq = state.notifications.reduce((m, n) => Math.max(m, Number(n.id) || 0), 0);
  saveNotifications();
  renderNotificationBadge();
  try { renderSessionList(); } catch { /* ignore */ }
  // 系统通知：新到达的服务端/跨工作区通知（本地 pushWebNotification 已触发的由 key 去重；
  // 首次加载既有历史未读不重复弹桌面通知）
  if (opts.initial !== true) {
    for (const item of newlyArrived) showSystemNotification(item);
  }
  autoReadVisibleNotifications();
}
async function syncNotificationsFromServer() {
  try {
    const data = await api('/api/notifications');
    if (Array.isArray(data?.notifications)) {
      mergeServerNotifications(data.notifications, { initial: !notificationInitialSyncDone });
      notificationInitialSyncDone = true;
    }
  } catch { /* 后端不支持或离线：保留本地 localStorage 通知 */ }
}
function syncNotificationRead(filter) {
  if (!filter) return;
  const body = {};
  if (Number.isFinite(filter.id)) body.id = Number(filter.id);
  if (typeof filter.key === 'string' && filter.key) body.key = filter.key;
  if (typeof filter.refId === 'string' && filter.refId) body.refId = filter.refId;
  if (typeof filter.sessionId === 'string' && filter.sessionId) body.sessionId = filter.sessionId;
  if (filter.all === true) body.all = true;
  if (Object.keys(body).length === 0) return;
  void queueNotificationSync(() => api('/api/notifications/read', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then((data) => {
    if (Array.isArray(data?.notifications)) mergeServerNotifications(data.notifications);
  }).catch(() => {}));
}
function autoReadVisibleNotifications() {
  if (document.hidden || !state.session) return;
  let changed = false;
  for (const item of state.notifications) {
    if (!item.read && item.sessionId === state.session) { item.read = true; changed = true; }
  }
  if (!changed) return;
  saveNotifications();
  renderNotificationBadge();
  try { renderSessionList(); } catch { /* ignore */ }
  syncNotificationRead({ sessionId: state.session });
}
function pushWebNotification({ category = 'info', sessionId = null, text = '', refId = undefined, key = undefined, read = undefined }) {
  if (!NOTIF_CATEGORIES.includes(category) || category === 'all') category = 'info';
  if (!text) return null;
  const itemKey = key || (refId
    ? `ref:${category === 'permission' ? 'approval' : category === 'question' ? 'ask' : category}:${refId}`
    : `local:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`);
  const item = {
    id: ++state.notifSeq,
    category,
    sessionId: sessionId || null,
    sessionTitle: sessionId ? sessionLabel(sessionId) : '',
    text: String(text),
    ts: Date.now(),
    read: typeof read === 'boolean' ? read : (sessionId ? (sessionId === state.session && !document.hidden) : false),
    ...(refId ? { refId: String(refId) } : {}),
    key: itemKey,
    serverSynced: false,
  };
  state.notifications.unshift(item);
  if (state.notifications.length > 80) state.notifications.length = 80;
  saveNotifications();
  renderNotificationBadge();
  try { renderSessionList(); } catch { /* 启动早期会话列表未就绪 */ }
  showSystemNotification(item);
  // 写入服务端存储（按 key 幂等；多客户端同时收到事件时由服务端去重，SSE 广播给其它客户端）
  void queueNotificationSync(() => api('/api/notifications', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      category: item.category, sessionId: item.sessionId, sessionTitle: item.sessionTitle,
      text: item.text, ts: item.ts, read: item.read,
      ...(item.refId ? { refId: item.refId } : {}), key: item.key,
    }),
  }).then((data) => {
    if (Array.isArray(data?.notifications)) mergeServerNotifications(data.notifications);
    else if (data?.notification) mergeServerNotifications([data.notification]);
  }).catch(() => {}));
  return item;
}
function markNotificationRead(id) {
  const item = state.notifications.find((n) => n.id === id);
  if (!item || item.read) return false;
  item.read = true;
  saveNotifications();
  renderNotificationBadge();
  try { renderSessionList(); } catch { /* ignore */ }
  syncNotificationRead({
    ...(item.serverSynced ? { id: item.id } : {}),
    ...(item.key ? { key: item.key } : {}),
  });
  return true;
}
function markNotificationsByRef(refId) {
  if (!refId) return 0;
  let n = 0;
  for (const item of state.notifications) {
    if (item.refId === refId && !item.read) { item.read = true; n++; }
  }
  if (n > 0) {
    saveNotifications();
    renderNotificationBadge();
    try { renderSessionList(); } catch { /* ignore */ }
  }
  syncNotificationRead({ refId });
  return n;
}
function markSessionNotificationsRead(sid) {
  let n = 0;
  for (const item of state.notifications) {
    if (item.sessionId === sid && !item.read) { item.read = true; n++; }
  }
  if (n > 0) {
    saveNotifications();
    renderNotificationBadge();
    try { renderSessionList(); } catch { /* ignore */ }
    syncNotificationRead({ sessionId: sid });
  }
  return n;
}
function markAllNotificationsRead() {
  let n = 0;
  for (const item of state.notifications) {
    if (!item.read) { item.read = true; n++; }
  }
  if (n > 0) {
    saveNotifications();
    renderNotificationBadge();
    try { renderSessionList(); } catch { /* ignore */ }
    syncNotificationRead({ all: true });
  }
  return n;
}
function clearReadNotifications() {
  const before = state.notifications.length;
  state.notifications = state.notifications.filter((n) => !n.read);
  const removed = before - state.notifications.length;
  saveNotifications();
  renderNotificationBadge();
  try { renderSessionList(); } catch { /* ignore */ }
  void queueNotificationSync(() => api('/api/notifications/clear-read', { method: 'POST' }).then((data) => {
    if (Array.isArray(data?.notifications)) mergeServerNotifications(data.notifications);
  }).catch(() => {}));
  return removed;
}
function openNotificationSession(sid) {
  if (!sid) return;
  const s = state.sessions.find((x) => x.id === sid);
  if (!s) return;
  selectSession(sid).catch((err) => notify(t('err.openSession', { msg: err.message || String(err) }), 'error'));
}
function openNotificationsModal(filter = 'all') {
  if (!NOTIF_CATEGORIES.includes(filter)) filter = 'all';
  state.notifFilter = filter;
  const modal = openDynamicModal(t('notif.title'), { cardClass: 'notif-card' });
  const body = modal.body;
  const desc = el('div', 'notif-desc', t('notif.desc'));
  const filters = el('div', 'notif-filters');
  const list = el('div', 'notif-list');
  const foot = el('div', 'export-footer');
  const hint = el('span', 'export-hint', '');
  const allBtn = el('button', 'secondary-button', t('notif.markAll'));
  allBtn.type = 'button';
  const clearBtn = el('button', 'secondary-button', t('notif.clearRead'));
  clearBtn.type = 'button';
  const closeBtn = el('button', 'primary-button', t('export.close'));
  closeBtn.type = 'button';
  closeBtn.addEventListener('click', () => modal.close());
  const actions = el('div', 'export-actions');
  actions.append(allBtn, clearBtn, closeBtn);
  foot.append(hint, actions);
  body.append(desc, filters, list, foot);
  const paint = () => {
    filters.innerHTML = '';
    for (const cat of NOTIF_CATEGORIES) {
      const count = cat === 'all' ? state.notifications.length : state.notifications.filter((n) => n.category === cat).length;
      const b = el('button', 'notif-filter' + (state.notifFilter === cat ? ' active' : ''));
      b.type = 'button';
      b.dataset.filter = cat;
      b.textContent = `${notifCategoryLabel(cat)} ${count}`;
      b.addEventListener('click', () => { state.notifFilter = cat; paint(); });
      filters.appendChild(b);
    }
    hint.textContent = t('notif.unread', { n: notificationUnreadCount() });
    allBtn.disabled = notificationUnreadCount() === 0;
    clearBtn.disabled = state.notifications.every((n) => !n.read);
    list.innerHTML = '';
    const items = state.notifications.filter((n) => state.notifFilter === 'all' || n.category === state.notifFilter);
    if (!items.length) {
      list.appendChild(el('div', 'dir-empty', state.notifications.length === 0 ? t('notif.empty') : t('notif.noneMatch')));
      return;
    }
    for (const note of items) {
      const row = el('div', 'notif-item' + (note.read ? '' : ' unread'));
      row.dataset.id = String(note.id);
      row.dataset.category = note.category;
      row.appendChild(el('span', 'notif-icon ' + note.category, NOTIF_ICONS[note.category] || '•'));
      const main = el('div', 'notif-main');
      const top = el('div', 'notif-top');
      top.appendChild(el('span', 'notif-cat', notifCategoryLabel(note.category)));
      if (note.sessionId) top.appendChild(el('span', 'notif-session', note.sessionTitle || sessionLabel(note.sessionId)));
      const d = new Date(note.ts || Date.now());
      top.appendChild(el('span', 'notif-time', `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`));
      if (!note.read) top.appendChild(el('span', 'notif-dot', '●'));
      main.appendChild(top);
      main.appendChild(el('div', 'notif-text', note.text));
      row.appendChild(main);
      row.addEventListener('click', () => {
        markNotificationRead(note.id);
        modal.close();
        if (note.sessionId) openNotificationSession(note.sessionId);
      });
      list.appendChild(row);
    }
  };
  allBtn.addEventListener('click', () => {
    const n = markAllNotificationsRead();
    notify(t('notif.allRead', { n }), 'success');
    paint();
  });
  clearBtn.addEventListener('click', () => {
    clearReadNotifications();
    notify(t('notif.cleared'), 'success');
    paint();
  });
  paint();
}

/* 应用内确认/输入弹窗（替代原生 prompt/confirm：样式与其它 modal 一致，
 * Esc/点遮罩/取消关闭；调用方一律 await）。
 * uiConfirm(message, danger=true) → Promise<boolean>
 * uiPrompt(message, initial='') → Promise<string|null>（取消=null） */
function openUiDialog({ title, bodyEl, okLabel, danger }) {
  closeAllComposerPops();
  ensureBotExpanded();
  return new Promise((resolve) => {
    let settled = false;
    const overlay = el('div', 'modal ui-dialog');
    overlay.id = 'ui-dialog';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    const card = el('div', 'modal-card');
    const head = el('div', 'modal-head');
    head.appendChild(el('h2', null, title));
    const x = el('button', 'icon-button', '✕');
    x.type = 'button';
    x.title = t('modal.close');
    x.setAttribute('aria-label', t('modal.close'));
    head.appendChild(x);
    card.appendChild(head);
    const body = el('div', 'modal-body');
    if (bodyEl) body.appendChild(bodyEl);
    const actions = el('div', 'dirpicker-actions');
    const spacer = el('span', 'dirpicker-spacer');
    const cancel = el('button', 'secondary-button', t('modal.cancel'));
    cancel.type = 'button';
    const ok = el('button', danger ? 'secondary-button danger' : 'primary-button', okLabel);
    ok.type = 'button';
    actions.append(spacer, cancel, ok);
    body.appendChild(actions);
    card.appendChild(body);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    const done = (v) => {
      if (settled) return;
      settled = true;
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(v);
    };
    const onKey = (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null); }
      else if (e.key === 'Enter' && e.target && e.target.tagName !== 'TEXTAREA' && e.target.tagName !== 'BUTTON') {
        e.preventDefault();
        ok.click();
      }
    };
    x.addEventListener('click', () => done(null));
    cancel.addEventListener('click', () => done(null));
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(null); });
    document.addEventListener('keydown', onKey, true);
    ok.addEventListener('click', () => done(true));
    const firstField = bodyEl?.querySelector('input, textarea, select');
    (firstField || (danger ? cancel : ok)).focus?.();
  });
}
function uiConfirm(message, danger = true) {
  const msg = el('div', 'ui-confirm-msg', message);
  return openUiDialog({ title: message.split('\n')[0].slice(0, 40), bodyEl: msg, okLabel: t('ask.confirm'), danger })
    .then((v) => v === true);
}
function uiPrompt(message, initial = '') {
  const wrap = el('div');
  wrap.appendChild(el('div', 'ui-confirm-msg', message));
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'cfg-text';
  input.value = initial ?? '';
  input.autocomplete = 'off';
  input.spellcheck = false;
  wrap.appendChild(input);
  return openUiDialog({ title: message.slice(0, 40), bodyEl: wrap, okLabel: t('ask.confirm'), danger: false })
    .then((v) => (v === true ? input.value : null));
}
function copyLastReply() {
  const blocks = document.querySelectorAll('#messages .msg.assistant');
  const last = blocks[blocks.length - 1];
  if (!last) return;
  const raw = typeof last._rawText === 'string' ? last._rawText : (last.querySelector('.md-body')?.textContent || '');
  copyText(raw.trim());
}
function copySessionTitle() { copyText($('#chat-title')?.textContent || ''); }
function copySessionId() { copyText(state.session || ''); }
function openSessionActionsMenu(session) {
  const s = typeof session === 'string' ? state.sessions.find((x) => x.id === session) : session;
  if (!s) return;
  const anchor = $('#chat-title') || document.body;
  const r = anchor.getBoundingClientRect();
  showSessionActions({ clientX: r.left + 24, clientY: r.bottom + 4 }, s);
}

/* —— ⌘K 搜索一切面板（会话 / 命令 / 文件 / 设置；无匹配 Enter 新建） ——
 * DOM id 与公开函数保持旧会话切换器兼容；文件结果只在当前 query 且面板仍打开时生效。 */
let swFilter = '';
let swSelIdx = 0;
let swItems = [];
let swFiles = [];
let swFileQuery = '';
let swFileLoading = false;
let swFileFailed = false;
let swFileSeq = 0;
let swFileTimer = null;
let swFileAbort = null;
const SW_FILE_DEBOUNCE_MS = 140;
const SW_RECOMMENDED_COMMANDS = ['/new', '/settings', '/model', '/permission', '/copy'];
/* 固定白名单：pane 始终来自这里，再交给 openSettingsPane 的安全映射。 */
const SW_SETTINGS_PANES = [
  { pane: 'general', labelKey: 'settings.general', descKey: 'settings.generalSub', keywords: 'general settings 通用 设置 权限 permission plan 计划 auto 自动审批 review 语言 language 工作区 workspace' },
  { pane: 'theme', labelKey: 'settings.theme', descKey: 'settings.themeSub', keywords: 'theme appearance color dark light system 主题 外观 配色 深色 浅色 亮色 暗色' },
  { pane: 'pet', labelKey: 'pet.settings', descKey: 'pet.showWebDesc', keywords: 'pet cat dog avatar desktop 宠物 猫 狗 形象 桌面' },
  { pane: 'apikey', labelKey: 'settings.apikey', descKey: 'settings.apikeySub', keywords: 'apikey api key provider model models 模型 配置 端点 密钥 providers' },
  { pane: 'mcp', labelKey: 'settings.mcp', descKey: 'settings.mcpSub', keywords: 'mcp server servers tools 服务 工具 服务器' },
  { pane: 'skills', labelKey: 'settings.skills', descKey: 'settings.skillsSub', keywords: 'skills skill 技能' },
  { pane: 'plugins', labelKey: 'settings.plugins', descKey: 'settings.pluginsSub', keywords: 'plugins plugin 插件' },
  { pane: 'history', labelKey: 'settings.history', descKey: 'settings.historySub', keywords: 'history data backup export import zip 数据 历史 导出 导入 备份' },
  { pane: 'shortcuts', labelKey: 'settings.shortcuts', descKey: 'settings.shortcutsSub', keywords: 'shortcuts shortcut keymap keyboard keys 快捷键 键位 键盘' },
  { pane: 'about', labelKey: 'settings.about', descKey: '', keywords: 'about version server account tools 关于 版本 服务 账号 工具' },
];

function swMatchesQuery(query, fields) {
  if (!query) return true;
  const hay = fields.filter((v) => v !== null && v !== undefined && v !== '').join(' ').toLowerCase();
  return query.split(/\s+/).filter(Boolean).every((token) => hay.includes(token));
}
function swSettingDesc(item) {
  return item.pane === 'about' ? t('palette.aboutDesc') : t(item.descKey);
}
function buildSessionSwitchGroups(rawQuery) {
  const q = rawQuery.trim();
  const query = q.toLowerCase();
  const groups = [];

  // 1) 会话：空 query 保持旧肌肉记忆（最近会话按原顺序全部列出）；非空匹配 title/id/project。
  const sessions = q
    ? (state.sessions || []).filter((s) => swMatchesQuery(query, [s.title, s.id, s.project, projectName(s.project || '')]))
    : (state.sessions || []).slice();
  if (sessions.length) {
    groups.push({
      title: t('palette.groupSessions'),
      items: sessions.map((s) => ({
        type: 'session',
        key: 'session:' + (s.id || ''),
        session: s,
        title: s.title || s.id || t('session.new'),
        meta: `${projectName(s.project || t('ws.unknown'))} · ${s.id || ''} · ${t('session.msgCount', { n: s.messages || 0 })}`,
        badge: t('palette.kindSession'),
        current: !!s.id && s.id === state.session,
      })),
    });
  }

  // 2) 斜杠命令：非空匹配命令名/说明；空 query 只附少量推荐命令。
  let commands;
  if (q) {
    commands = SLASH_COMMANDS.filter((c) => swMatchesQuery(query, [c.name, c.name.replace(/^\//, ''), c.desc]));
  } else {
    commands = SW_RECOMMENDED_COMMANDS
      .map((name) => SLASH_COMMANDS.find((c) => c.name === name))
      .filter(Boolean);
  }
  if (commands.length) {
    const seen = new Set();
    commands = commands.filter((c) => !seen.has(c.name) && seen.add(c.name));
    groups.push({
      title: q ? t('palette.groupCommands') : t('palette.groupRecommended'),
      items: commands.map((c) => ({
        type: 'command',
        key: 'command:' + c.name,
        command: c,
        title: c.name,
        meta: c.desc,
        badge: t('palette.kindCommand'),
        needsArg: !!c.needsArg,
      })),
    });
  }

  if (q) {
    // 3) 文件：仅非空 query 展示；只接受与当前 query 对应的文件结果。
    const fileItems = swFileQuery === q ? swFiles : [];
    const fileGroup = { title: t('palette.groupFiles'), items: [], status: '', error: false };
    for (const f of fileItems) {
      fileGroup.items.push({
        type: 'file',
        key: 'file:' + f.path + (f.isDir ? '/' : ''),
        file: f,
        title: f.isDir ? f.name + '/' : f.name,
        meta: f.path,
        badge: f.isDir ? t('palette.kindDir') : t('palette.kindFile'),
      });
    }
    if (swFileLoading) fileGroup.status = t('palette.loadingFiles');
    else if (swFileFailed) { fileGroup.status = t('palette.fileSearchFailed'); fileGroup.error = true; }
    if (fileGroup.items.length || fileGroup.status) groups.push(fileGroup);

    // 4) 设置面板：固定白名单 + 安全映射，避免把查询当 pane 注入。
    const settings = SW_SETTINGS_PANES.filter((item) =>
      swMatchesQuery(query, [t(item.labelKey), item.pane, item.keywords, swSettingDesc(item)]));
    if (settings.length) {
      groups.push({
        title: t('palette.groupSettings'),
        items: settings.map((item) => ({
          type: 'setting',
          key: 'setting:' + item.pane,
          setting: item,
          title: t(item.labelKey),
          meta: swSettingDesc(item),
          badge: t('palette.kindSetting'),
        })),
      });
    }
  }
  return groups;
}

function toggleSessionSwitch() {
  const m = $('#session-switch-modal');
  if (!m) return;
  if (m.classList.contains('hidden')) openSessionSwitch();
  else closeSessionSwitch();
}
function openSessionSwitch() {
  const inp = $('#sw-search');
  const modal = $('#session-switch-modal');
  if (!inp || !modal) return;
  closeAllComposerPops();
  if (cmdPalette) cmdPalette.classList.add('hidden');
  closeMentionPop();
  ensureBotExpanded();
  resetSwFileSearchState();
  modal.classList.remove('hidden');
  inp.value = '';
  inp.setAttribute('aria-expanded', 'true');
  swFilter = '';
  swSelIdx = 0;
  swItems = [];
  renderSessionSwitch();
  inp.focus();
}
function closeSessionSwitch() {
  const modal = $('#session-switch-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  const inp = $('#sw-search');
  if (inp) inp.setAttribute('aria-expanded', 'false');
  resetSwFileSearchState();
  swItems = [];
  swSelIdx = 0;
}
function resetSwFileSearchState() {
  if (swFileTimer) { clearTimeout(swFileTimer); swFileTimer = null; }
  swFileSeq++;
  if (swFileAbort) {
    try { swFileAbort.abort(); } catch { /* ignore */ }
    swFileAbort = null;
  }
  swFiles = [];
  swFileQuery = '';
  swFileLoading = false;
  swFileFailed = false;
}
function scheduleSwFileSearch() {
  if (swFileTimer) { clearTimeout(swFileTimer); swFileTimer = null; }
  swFileSeq++;
  if (swFileAbort) {
    try { swFileAbort.abort(); } catch { /* ignore */ }
    swFileAbort = null;
  }
  swFiles = [];
  swFileFailed = false;
  const query = swFilter.trim();
  swFileQuery = query;
  if (!query) { swFileLoading = false; return; }
  swFileLoading = true;
  const modal = $('#session-switch-modal');
  if (!modal || modal.classList.contains('hidden')) { swFileLoading = false; return; }
  const seq = swFileSeq;
  swFileTimer = setTimeout(async () => {
    swFileTimer = null;
    const isCurrent = () => seq === swFileSeq
      && swFilter.trim() === query
      && !$('#session-switch-modal').classList.contains('hidden');
    if (!isCurrent()) return;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    swFileAbort = controller;
    try {
      const data = await api(
        '/api/files?q=' + encodeURIComponent(query),
        controller ? { signal: controller.signal } : undefined,
      );
      if (!isCurrent()) return;
      swFiles = (Array.isArray(data) ? data : [])
        .filter((f) => f && typeof f.path === 'string' && typeof f.name === 'string');
      swFileLoading = false;
      swFileFailed = false;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      if (!isCurrent()) return;
      swFiles = [];
      swFileLoading = false;
      swFileFailed = true;
    } finally {
      if (swFileAbort === controller) swFileAbort = null;
    }
    if (!isCurrent()) return;
    renderSessionSwitch({ preserveSelection: true });
  }, SW_FILE_DEBOUNCE_MS);
}
function updateSwSelectionDom(scroll) {
  const list = $('#sw-list');
  const inp = $('#sw-search');
  if (!list) return;
  let selectedRow = null;
  list.querySelectorAll('.sw-item[data-sw-index]').forEach((row) => {
    const selected = Number(row.dataset.swIndex) === swSelIdx;
    row.classList.toggle('selected', selected);
    row.setAttribute('aria-selected', selected ? 'true' : 'false');
    if (selected) selectedRow = row;
  });
  if (inp) {
    if (selectedRow) inp.setAttribute('aria-activedescendant', selectedRow.id);
    else inp.removeAttribute('aria-activedescendant');
  }
  if (selectedRow && scroll) selectedRow.scrollIntoView({ block: 'nearest' });
}
function setSwSelection(index, scroll = true) {
  if (index < 0 || index >= swItems.length) return;
  swSelIdx = index;
  updateSwSelectionDom(scroll);
}
function moveSwSelection(delta) {
  if (!swItems.length) return;
  const next = Math.max(0, Math.min(swSelIdx + delta, swItems.length - 1));
  if (next !== swSelIdx) setSwSelection(next, true);
}
function confirmSwSelection() {
  const item = swItems[swSelIdx];
  if (item) { executeSwItem(item); return; }
  const text = swFilter.trim();
  // 文件搜索仍在防抖/请求中：保持面板与 loading 状态，不能把文件名误当无匹配消息发送。
  if (text && swFileLoading) return;
  // 无匹配 → 新建会话并发送输入文本（保留旧 Cmd+K 肌肉记忆）
  closeSessionSwitch();
  if (text) newSession().then(() => { state._sending = true; void doSend(text); }).catch((err) => console.error(err));
}
function renderSessionSwitch(opts = {}) {
  const list = $('#sw-list');
  if (!list) return;
  const prevKey = opts.preserveSelection ? swItems[swSelIdx]?.key : null;
  const groups = buildSessionSwitchGroups(swFilter);
  swItems = [];
  for (const group of groups) swItems.push(...group.items);
  if (prevKey) {
    const idx = swItems.findIndex((item) => item.key === prevKey);
    if (idx >= 0) swSelIdx = idx;
  }
  if (!swItems.length) swSelIdx = 0;
  else swSelIdx = Math.max(0, Math.min(swSelIdx, swItems.length - 1));

  list.replaceChildren();
  let flatIdx = 0;
  let groupIdx = 0;
  for (const group of groups) {
    const wrap = el('div', 'sw-group');
    wrap.setAttribute('role', 'group');
    const headId = `sw-group-${groupIdx++}`;
    const head = el('div', 'sw-group-head');
    head.id = headId;
    head.appendChild(el('span', 'sw-group-title', group.title));
    if (group.items.length) head.appendChild(el('span', 'sw-group-count', String(group.items.length)));
    wrap.appendChild(head);
    wrap.setAttribute('aria-labelledby', headId);
    if (group.status) {
      const status = el('div', 'sw-status' + (group.error ? ' error' : ''), group.status);
      status.setAttribute('role', 'status');
      wrap.appendChild(status);
    }
    for (const item of group.items) {
      const idx = flatIdx++;
      const row = el('div', 'sw-item' + (idx === swSelIdx ? ' selected' : ''));
      row.id = `sw-opt-${idx}`;
      row.dataset.swIndex = String(idx);
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', idx === swSelIdx ? 'true' : 'false');
      row.appendChild(el('span', `sw-badge ${item.type}`, item.badge));
      const main = el('div', 'sw-main');
      const title = el('div', 'sw-title', item.title);
      title.title = item.title;
      main.appendChild(title);
      if (item.meta) {
        const meta = el('div', 'sw-meta', item.meta);
        meta.title = item.meta;
        main.appendChild(meta);
      }
      row.appendChild(main);
      const tail = el('div', 'sw-tail');
      if (item.current) tail.appendChild(el('span', 'sw-current', t('palette.current')));
      if (item.needsArg) tail.appendChild(el('span', 'sw-arg-chip', t('palette.needsArg')));
      if (tail.childNodes.length) row.appendChild(tail);
      row.addEventListener('mouseenter', () => { if (swSelIdx !== idx) setSwSelection(idx, false); });
      row.addEventListener('click', (event) => { event.preventDefault(); executeSwItem(item); });
      wrap.appendChild(row);
    }
    list.appendChild(wrap);
  }
  if (!swItems.length) {
    const raw = swFilter.trim();
    const empty = el('div', 'sw-empty', raw
      ? t('palette.noResultsCreate', { q: raw })
      : t('palette.noData'));
    empty.setAttribute('role', 'status');
    list.appendChild(empty);
  }
  updateSwSelectionDom(true);
}
function executeSwItem(item) {
  if (!item) return;
  if (item.type === 'session') { pickSession(item.session); return; }
  if (item.type === 'setting') {
    closeSessionSwitch();
    openSettingsPane(item.setting.pane);
    return;
  }
  if (item.type === 'file') { insertSwFile(item.file); return; }
  if (item.type === 'command') {
    const cmd = item.command;
    closeSessionSwitch();
    closeAllComposerPops();
    if (cmdPalette) cmdPalette.classList.add('hidden');
    closeMentionPop();
    if (cmd.needsArg) {
      // 需要参数的命令统一预填到输入框，用户补全后自行提交（不会直接触发后端）。
      input.value = cmd.name + ' ';
      autoResize();
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      return;
    }
    Promise.resolve(runSlashCommand(cmd.name))
      .catch((err) => notify(t('cmd.failed', { msg: err.message }), 'error'));
  }
}
function insertSwFile(file) {
  if (!file || !file.path) return;
  const path = String(file.path).replace(/\\/g, '/');
  const mention = '@' + path + (file.isDir ? '/' : '') + ' ';
  const start = Number.isInteger(input.selectionStart) ? input.selectionStart : input.value.length;
  const end = Number.isInteger(input.selectionEnd) ? input.selectionEnd : start;
  const before = input.value.slice(0, start);
  const after = input.value.slice(end);
  const sep = before && !/\s$/.test(before) ? ' ' : '';
  input.value = before + sep + mention + after;
  const caret = (before + sep + mention).length;
  closeSessionSwitch();
  autoResize();
  input.focus();
  input.setSelectionRange(caret, caret);
  if (cmdPalette) cmdPalette.classList.add('hidden');
  closeMentionPop();
}
function pickSession(s) {
  closeSessionSwitch();
  selectSession(s.id).catch((e) => console.error(e));
}

/* —— ⌘/ 快捷键速查表（可搜索 + 点击跳转设置对应项） —— */
let scFilter = '';
function toggleCheatsheet() {
  const m = $('#shortcuts-modal');
  if (!m) return;
  if (m.classList.contains('hidden')) openCheatsheet();
  else m.classList.add('hidden');
}
function openCheatsheet() {
  const body = $('#shortcuts-body');
  if (!body) return;
  closeAllComposerPops();
  ensureBotExpanded();
  body.innerHTML = '';
  const q = scFilter.trim();
  for (const g of GROUP_IDS) {
    // 搜索匹配：id/分组/绑定键（纯函数）+ i18n 化的功能名/描述/分组标签
    const feats = SHORTCUT_FEATURES.filter((f) => f.group === g && cheatsheetMatches(f, q, `${featureLabel(f)} ${featureDesc(f)}`));
    if (!feats.length) continue;
    body.appendChild(el('div', 'scs-group-title', t('shortcut.group' + g[0].toUpperCase() + g.slice(1))));
    for (const f of feats) {
      const bind = getBinding(f);
      const row = el('div', 'scs-row');
      row.title = t('shortcut.jumpToSettings');
      const label = el('div', 'scs-label', featureLabel(f));
      label.title = featureDesc(f);
      row.appendChild(label);
      const chip = el('kbd', 'kbd-chip' + (bind === null ? ' disabled' : ''), bind === null ? t('shortcut.disabled') : (bind ? formatCombo(bind) : t('shortcut.unbound')));
      row.appendChild(chip);
      // 点击条目 → 关闭速查表，跳转 设置 → 快捷键 对应项（高亮 + 滚动到可见）
      row.addEventListener('click', () => jumpToShortcutSettings(f.id));
      body.appendChild(row);
    }
  }
  if (q && !body.children.length) {
    body.appendChild(el('div', 'scs-empty', t('shortcut.noMatch', { q })));
  }
  $('#shortcuts-modal').classList.remove('hidden');
  const search = $('#sc-search');
  if (search) { search.value = q; search.focus(); }
}
/** 速查表条目 → 设置-快捷键对应项：跳转并高亮该功能行（可立即录制新绑定） */
function jumpToShortcutSettings(id) {
  $('#shortcuts-modal').classList.add('hidden');
  openSettings();
  // 激活「快捷键」pane（与设置导航点击同逻辑）
  document.querySelectorAll('.settings-nav-item').forEach((n) => n.classList.toggle('active', n.dataset.pane === 'shortcuts'));
  document.querySelectorAll('#settings-modal .settings-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === 'shortcuts'));
  scHighlightId = id; // 先记目标：renderShortcutsSettings 重建行时重新应用（异步 refreshStatus 不会冲掉）
  renderShortcutsSettings();
  const row = document.querySelector(`.sc-row[data-feature="${id}"]`);
  if (row) row.scrollIntoView({ block: 'center' });
  setTimeout(() => { scHighlightId = null; }, 2400);
}

/* —— 设置 → 快捷键 pane（录制 / 清除 / 禁用 / 冲突检测 / 恢复默认） —— */
let recordingFeatureId = null;
// 速查表点击跳转的高亮目标：renderShortcutsSettings 重建行时重新应用——openSettings 里的
// refreshStatus() 是异步的，回来后可能再次 renderShortcutsSettings 把行整个重建（此前
// 实测高亮在 0.1s 内消失）；记录 id 让每次重绘都带上 sc-highlight，超时后清空
let scHighlightId = null;
function startRecording(id) {
  closeSessionActions();
  recordingFeatureId = id;
  renderShortcutsSettings();
}
function renderShortcutsSettings() {
  const box = $('#shortcuts-list');
  if (!box) return;
  box.innerHTML = '';
  for (const g of GROUP_IDS) {
    const feats = SHORTCUT_FEATURES.filter((f) => f.group === g);
    if (!feats.length) continue;
    box.appendChild(el('div', 'sc-group-title', t('shortcut.group' + g[0].toUpperCase() + g.slice(1))));
    for (const f of feats) {
      const bind = getBinding(f);
      const row = el('div', 'sc-row' + (recordingFeatureId === f.id ? ' recording' : '') + (scHighlightId === f.id ? ' sc-highlight' : ''));
      row.dataset.feature = f.id; // 速查表点击跳转定位用（jumpToShortcutSettings 滚动+高亮）
      const info = el('div', 'sc-info');
      info.appendChild(el('h4', null, featureLabel(f)));
      info.appendChild(el('p', null, featureDesc(f)));
      row.appendChild(info);
      const chip = el('kbd', 'kbd-chip' + (bind === null ? ' disabled' : ''), bind === null ? t('shortcut.disabled') : (bind ? formatCombo(bind) : t('shortcut.unbound')));
      chip.title = featureDesc(f);
      row.appendChild(chip);
      const rec = el('button', 'secondary-button sc-rec', recordingFeatureId === f.id ? t('shortcut.recording') : t('shortcut.record'));
      rec.type = 'button';
      rec.addEventListener('click', () => startRecording(f.id));
      row.appendChild(rec);
      // 启用/禁用开关：默认键为 null（斜杠命令）且未绑定时不显示
      if (f.defaultCombo !== null || bind !== null) {
        const en = document.createElement('input');
        en.type = 'checkbox';
        en.className = 'toggle-switch';
        en.checked = bind !== null;
        en.title = t('shortcut.enabled');
        en.addEventListener('change', () => {
          setShortcutOverride(undefined, f.id, en.checked ? (f.defaultCombo || null) : null);
          renderShortcutsSettings();
        });
        row.appendChild(en);
      }
      box.appendChild(row);
    }
  }
  const restore = el('button', 'primary-button sc-restore', t('shortcut.restore'));
  restore.type = 'button';
  restore.addEventListener('click', async () => {
    if (await uiConfirm(t('shortcut.restoreConfirm'), false)) {
      try { localStorage.removeItem(SHORTCUTS_STORAGE_KEY); } catch { /* ignore */ }
      recordingFeatureId = null;
      renderShortcutsSettings();
    }
  });
  box.appendChild(restore);
}

/* —— 录制捕获（capture 阶段先于分发器执行，防止录制按键触发已绑定功能） —— */
function shortcutRecorder(e) {
  if (recordingFeatureId === null) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'Escape') { recordingFeatureId = null; renderShortcutsSettings(); return; }
  if (e.key === 'Backspace') {
    setShortcutOverride(undefined, recordingFeatureId, null);
    recordingFeatureId = null;
    renderShortcutsSettings();
    return;
  }
  if (isModifierOnly(e)) return; // 等待实际按键
  const combo = comboVariants(e)[0];
  const clash = findShortcutClash(SHORTCUT_FEATURES, (f) => getBinding(f), recordingFeatureId, combo);
  if (clash) {
    notify(t('shortcut.conflict', { combo: formatCombo(combo), label: featureLabel(clash) }), 'error');
    return;
  }
  setShortcutOverride(undefined, recordingFeatureId, combo);
  recordingFeatureId = null;
  renderShortcutsSettings();
}

function hasBlockingOverlay() {
  if (document.querySelector('.ctx-menu')) return true;
  if (document.querySelector('.modal:not(.hidden)')) return true;
  if (document.querySelector('#cmd-panel:not(.hidden)')) return true;
  return ['#permission-pop', '#model-pop', '#cmd-palette', '#mention-pop']
    .some((sel) => { const n = $(sel); return n && !n.classList.contains('hidden'); });
}

/* —— 全局分发（bubble 阶段；录制捕获先拦截） —— */
function shortcutDispatcher(e) {
  if (e.repeat || isModifierOnly(e) || e.isComposing || e.keyCode === 229) return;
  const active = document.activeElement;
  const editable = isEditableTarget(active);
  for (const combo of comboVariants(e)) {
    // Shift+Tab 仅在无浮层/弹窗且焦点在 #input / #messages / document.body 时循环权限，
    // 绝不劫持按钮/表单/弹窗内的反向 Tab 聚焦。
    const permFeat = SHORTCUT_FEATURES.find((f) => f.id === 'cyclePermission');
    const permBind = permFeat ? getBinding(permFeat) : null;
    if (permBind && combosEqual(combo, permBind) && combosEqual(permBind, 'Shift+Tab')) {
      const allowedTarget = !active || active === document.body || active === input || active === $('#messages');
      if (hasBlockingOverlay() || !allowedTarget) return;
      e.preventDefault();
      e.stopPropagation();
      permFeat.run();
      return;
    }
    const hit = matchShortcut(SHORTCUT_FEATURES, (f) => getBinding(f), combo, editable);
    if (hit) {
      e.preventDefault();
      e.stopPropagation();
      hit.run();
      return;
    }
  }
}
document.addEventListener('keydown', shortcutRecorder, true);
document.addEventListener('keydown', shortcutDispatcher);

/* ---------------- 输入 / 发送 ---------------- */
const input = $('#input');
function autoResize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 200) + 'px';
}
let inputWidth = input.clientWidth;
new ResizeObserver(() => {
  const width = input.clientWidth;
  if (width === inputWidth) return;
  inputWidth = width;
  autoResize(); // 窗口/侧栏改变宽度后，已有草稿也要按新折行数增高。
}).observe(input);
input.addEventListener('input', () => {
  autoResize();
  const text = input.value;
  // 斜杠命令联想
  if (text.startsWith('/') && !text.includes('\n')) {
    renderCmdPalette(text);
    closeMentionPop();
    return;
  }
  cmdPalette.classList.add('hidden');
  // @ 提及文件
  const atMatch = text.slice(0, input.selectionStart).match(/@([^\s@]*)$/);
  if (atMatch) {
    mentionAtPos = input.selectionStart - atMatch[0].length;
    renderMention(atMatch[1]);
  } else {
    closeMentionPop();
  }
});
input.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  // 斜杠命令 palette 导航
  if (!cmdPalette.classList.contains('hidden')) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveCmdSel(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveCmdSel(-1); return; }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); acceptCmdSel(); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cmdPalette.classList.add('hidden'); return; }
  }
  // @ 提及导航
  if (!mentionPop.classList.contains('hidden')) {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveMentionSel(1); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); moveMentionSel(-1); return; }
    if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); acceptMention(); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMentionPop(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitComposer({ steer: e.metaKey || e.ctrlKey });
  }
});
document.addEventListener('keydown', (e) => {
  // ⌘/Ctrl+K 新建会话、/ 聚焦搜索已移入快捷键注册表（Doc/specs/keyboard-shortcuts-spec.md）：
  // ⌘N=新建、⌘K=会话快速切换、/ = 聚焦搜索（裸键，输入框聚焦时不触发）
  if (e.key === 'Escape') {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    // 严格按最顶层到最底层 if / else if 消费，每次 Esc 只关闭最顶层一个浮层/弹窗，绝不穿透
    if (document.querySelector('.ctx-menu')) { e.preventDefault(); closeSessionActions(); return; }
    const dynamicModal = [...document.querySelectorAll('.modal.dynamic-modal:not(.hidden)')].pop();
    if (dynamicModal) { e.preventDefault(); (dynamicModal._closeModal ? dynamicModal._closeModal() : dynamicModal.remove()); return; }
    if ($('#cmd-panel') && !$('#cmd-panel').classList.contains('hidden')) { e.preventDefault(); closeCmdPanel(); return; }
    if ($('#screen-capture-modal') && !$('#screen-capture-modal').classList.contains('hidden')) { e.preventDefault(); closeScreenCapture(); return; }
    if ($('#attachment-preview') && !$('#attachment-preview').classList.contains('hidden')) { e.preventDefault(); closeAttachmentPreview(); return; }
    if ($('#desktop-settings') && !$('#desktop-settings').classList.contains('hidden')) { e.preventDefault(); $('#desktop-settings').classList.add('hidden'); return; }
    if ($('#skill-create-modal') && !$('#skill-create-modal').classList.contains('hidden')) { e.preventDefault(); closeSkillCreate(); return; }
    if ($('#mc-model-edit') && !$('#mc-model-edit').classList.contains('hidden')) { e.preventDefault(); closeMcModelEdit(); return; }
    if ($('#shortcuts-modal') && !$('#shortcuts-modal').classList.contains('hidden')) { e.preventDefault(); $('#shortcuts-modal').classList.add('hidden'); return; }
    if ($('#rewind-modal') && !$('#rewind-modal').classList.contains('hidden')) { e.preventDefault(); $('#rewind-modal').classList.add('hidden'); return; }
    if ($('#dirpicker-modal') && !$('#dirpicker-modal').classList.contains('hidden')) { e.preventDefault(); closeDirPicker(); return; }
    if ($('#session-switch-modal') && !$('#session-switch-modal').classList.contains('hidden')) { e.preventDefault(); closeSessionSwitch(); return; }
    if ($('#stash-modal') && !$('#stash-modal').classList.contains('hidden')) { e.preventDefault(); closeStashModal(); return; }
    if ($('#settings-modal') && !$('#settings-modal').classList.contains('hidden')) { e.preventDefault(); closeSettings(); return; }
    const anyPopOpen = ['#permission-pop', '#model-pop'].some((sel) => $(sel) && !$(sel).classList.contains('hidden'));
    if (anyPopOpen) { e.preventDefault(); closeAllComposerPops(); return; }
    if (cmdPalette && !cmdPalette.classList.contains('hidden')) { e.preventDefault(); cmdPalette.classList.add('hidden'); return; }
    if (mentionPop && !mentionPop.classList.contains('hidden')) { e.preventDefault(); closeMentionPop(); return; }
    const openPetPanel = document.querySelector('.pet-panel:not([hidden])');
    if (openPetPanel) { e.preventDefault(); openPetPanel.hidden = true; return; }
    if ($('#app').classList.contains('sidebar-open')) { e.preventDefault(); $('#app').classList.remove('sidebar-open'); return; }
    // 无任何浮层/面板打开：bot 模式隐藏窗口，普通模式且运行中停止回复
    if (desktopMode && desktop?.hide) { e.preventDefault(); desktop.hide(); return; }
    if (sessionRunning()) { e.preventDefault(); cancelCurrentRun(); }
  }
});

/* 统一提交入口（Enter 与 #btn-send 共用）：处理斜杠命令、排队/打断与发送锁 */
function submitComposer(opts = {}) {
  if (state._sending) return;
  const text = input.value.trim();
  if (!text && !state.attachments.length) return;
  // 斜杠命令：直接执行（不发送给 Agent）
  if (text.startsWith('/')) {
    cmdPalette.classList.add('hidden');
    closeMentionPop();
    input.value = '';
    autoResize();
    runSlashCommand(text);
    return;
  }
  if (sessionRunning()) {
    if (state.attachments.length) { notify(t('attach.running'), 'info'); return; } // 运行中不支持附件
    if (opts.steer) steerMessage(text);
    else queueMessage(text);
    return;
  }
  state._sending = true;
  void doSend(text);
}

/* 纯发送（不检查 running 状态，由调用方保证）；text 为空但带附件也可发送 */
async function doSend(text) {
  const image = state.attachments.find(a => a.kind === 'image');
  if (image && !modelSupportsImage()) {
    state._sending = false;
    notify(t('attach.modelNoImage', { name: image.name }), 'error');
    return;
  }
  // 快速输入框发出第一条消息时展开成对话卡片；主进程同步调整窗口高度。
  if (desktopMode) { applyDesktopCompact(false); desktop?.expandBotWindow?.(); }
  input.value = '';
  autoResize();
  const atts = state.attachments.slice();
  if (atts.length) { state.attachments = []; renderAttachList(); }
  setEmptyState(false);
  state.historyCache = null; // 新回合落盘后历史变化：旧缓存作废（防“加载更多”刷掉本轮）
  let optimisticUser = null;
  try {
    if (!state.session) {
      const createCwd = state.draftCwd || state.status?.cwd || null;
      const data = await api('/api/sessions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(createCwd ? { cwd: createCwd } : {}),
      });
      state.session = data.id;
      state.draftCwd = null;
      void desktop?.setSession?.(data.id);
      petWidget?.setSession(data.id);
      if (!state.sessions.some((s) => s.id === data.id)) {
        state.sessions.unshift({ id: data.id, title: t('session.new'), messages: 0, created: Date.now(), updated: Date.now(), project: data.cwd || createCwd || state.status?.cwd });
      }
      renderSessionList();
    }
    state.runningSessions.add(state.session);
    state._localRunning.add(state.session); // 本地运行标记：status 覆盖前保持圆环/取消态
    // 新一轮开始：重置本轮累计（run.end 已重置，这里兜底——队列连发时保证本轮 footer 纯净）
    state.turnUsages = [];
    state.turnTokens = { prompt: 0, completion: 0, cached: 0, costUsd: 0 };
    state.turnLlmMs = 0;
    state.turnGenMs = 0;
    state.turnFirstTokenSum = 0;
    state.turnFirstTokenCount = 0;
    updateComposer();
    updateStatusText();
    // 乐观回显：先显示用户消息（含附件），再预建 thinking（保证顺序 user -> thinking，
    // 避免预建 thinking 跑到用户消息上方；SSE 的 user.message 重复到达时去重）
    optimisticUser = userBlock(state.session, text, atts);
    if (currentThinking) { currentThinking.finish(); currentThinking = null; }
    currentReplyArea = null;
    currentThinking = startLiveThinking(state.session);
    state._pendingUserText = text;
    scrollBottom();
    await api(`/api/sessions/${state.session}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        text,
        attachments: atts.map((a) => (a.kind === 'image'
          ? { kind: 'image', name: a.name, dataUrl: a.dataUrl }
          : a.kind === 'text'
            ? { kind: 'text', name: a.name, content: a.content }
            : { kind: 'path', name: a.name })),
      }),
    });
  } catch (e) {
    if (state.session) {
      state.runningSessions.delete(state.session);
      state._localRunning.delete(state.session);
    }
    state._pendingUserText = null;
    // 移除未发出的乐观回显气泡，恢复草稿与附件，给出错误提示
    if (optimisticUser?._el) optimisticUser._el.remove();
    if (currentThinking) { currentThinking.finish(); currentThinking = null; }
    if (!input.value && text) { input.value = text; autoResize(); }
    if (atts.length) { state.attachments = atts; renderAttachList(); }
    notify(t('send.failed', { msg: e.message }), 'error');
    if (!state.session || $('#messages').children.length === 0) renderWelcome();
    updateComposer();
    updateStatusText();
  } finally {
    state._sending = false;
  }
}

/* 空闲发送（保留向后兼容别名，走统一 submitComposer） */
function sendMessage() {
  submitComposer();
}

/* 运行中 Enter → 入队 */
/** 运行中排队：写入服务端持久 inbox（OpenCode input_inbox 对等；SSE inbox.updated 同步多端） */
async function queueMessage(text) {
  if (!state.session) {
    state.messageQueue.push(text);
    input.value = '';
    autoResize();
    renderQueueList();
    updateComposer();
    return;
  }
  const sid = state.session;
  try {
    const d = await api(`/api/sessions/${sid}/inbox`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, mode: 'queue' }),
    });
    if (state.session === sid) state.inbox = Array.isArray(d.items) ? d.items : state.inbox;
  } catch (e) {
    notify(t('send.failed', { msg: e.message }), 'error');
    return;
  }
  input.value = '';
  autoResize();
  renderQueueList();
  updateComposer();
  updateStatusText();
}

/* 队列项数据模型：{ id, text, steer, mode }（steerText 为当前轮打断的本地即时标记） */
function queueItems() {
  const items = [];
  if (state.steerText) items.push({ id: null, text: state.steerText, steer: true, mode: 'steer' });
  for (const it of state.inbox) items.push({ id: it.id, text: it.text, steer: it.mode === 'steer', mode: it.mode || 'queue' });
  if (items.length === 0 && state.messageQueue.length) {
    return state.messageQueue.map((text) => ({ id: null, text, steer: false, mode: 'queue' }));
  }
  return items;
}

function renderQueueList() {
  const list = $('#queue-list');
  if (!list) return;
  const items = queueItems();
  if (!items.length) { list.classList.add('hidden'); list.innerHTML = ''; return; }
  list.classList.remove('hidden');
  list.innerHTML = '';
  items.forEach((item, i) => {
    const row = el('div', 'queue-item' + (item.steer ? ' steer' : ''));
    row.dataset.index = String(i);
    row.dataset.steer = String(item.steer);
    row.draggable = true;

    // 拖拽手柄
    const drag = el('span', 'qi-drag', '');
    drag.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="6" r="1.5"/><circle cx="9" cy="12" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="9" cy="18" r="1.5"/><circle cx="15" cy="18" r="1.5"/></svg>';
    row.appendChild(drag);

    // 徽标
    const badge = el('span', 'qi-badge ' + (item.steer ? 'steer' : 'queue'), item.steer ? '↑' : 'Q');
    row.appendChild(badge);

    // 文本（双击编辑）
    const text = el('div', 'qi-text', item.text);
    text.addEventListener('dblclick', () => {
      text.setAttribute('contenteditable', 'true');
      text.focus();
      // 选中全部
      const range = document.createRange();
      range.selectNodeContents(text);
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(range);
    });
    text.addEventListener('blur', () => {
      const newText = text.textContent.trim();
      text.removeAttribute('contenteditable');
      if (!newText) { void removeQueueItem(i); return; }
      text.textContent = newText;
      if (item.id && state.session) {
        const sid = state.session;
        void api(`/api/sessions/${sid}/inbox/${encodeURIComponent(item.id)}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: newText }),
        }).then((d) => {
          if (state.session === sid && Array.isArray(d.items)) { state.inbox = d.items; renderQueueList(); }
        }).catch(() => {});
        return;
      }
      // 旧本地队列兼容
      if (item.steer) state.steerText = newText;
      else state.messageQueue[i - (state.steerText ? 1 : 0)] = newText;
    });
    text.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') { e.preventDefault(); text.blur(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); text.textContent = item.text; text.removeAttribute('contenteditable'); text.blur(); }
    });
    row.appendChild(text);

    // 操作按钮
    const actions = el('div', 'qi-actions');

    // 转 steer / 转 queue 按钮
    const toggleBtn = el('button', 'qi-btn', '');
    if (!item.steer) {
      // Q → ↑（转 steer）
      toggleBtn.title = t('queue.toSteer');
      toggleBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M13 2L4 14h7l-1 8 9-12h-7z" fill="currentColor" stroke="none"/></svg>';
      toggleBtn.addEventListener('click', (e) => { e.stopPropagation(); toSteer(i); });
    } else {
      // ↑ → Q（转 queue）
      toggleBtn.title = t('queue.toQueue');
      toggleBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 12h14M12 5v14" stroke-width="2"/></svg>';
      toggleBtn.addEventListener('click', (e) => { e.stopPropagation(); toQueue(i); });
    }
    actions.appendChild(toggleBtn);

    // 取回按钮（Take Back：服务端原子移除并返回原文；输入框有草稿时存入 Stash 不覆盖）
    if (item.id && !item.steer) {
      const takeBtn = el('button', 'qi-btn qi-take');
      takeBtn.title = t('queue.takeBack');
      takeBtn.setAttribute('aria-label', t('queue.takeBack'));
      takeBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M9 14l-4-4 4-4M5 10h9a4 4 0 010 8h-3" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      takeBtn.addEventListener('click', (e) => { e.stopPropagation(); void takeBackQueueItem(i); });
      actions.appendChild(takeBtn);
    }

    // 删除按钮
    const delBtn = el('button', 'qi-btn', '');
    delBtn.title = t('queue.remove');
    delBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="M18 6 6 18M6 6l12 12"/></svg>';
    delBtn.addEventListener('click', (e) => { e.stopPropagation(); void removeQueueItem(i); });
    actions.appendChild(delBtn);

    row.appendChild(actions);

    // 拖拽事件
    row.addEventListener('dragstart', (e) => {
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(i));
    });
    row.addEventListener('dragend', () => {
      row.classList.remove('dragging');
      list.querySelectorAll('.queue-item').forEach((n) => n.classList.remove('drag-over'));
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      const fromIdx = parseInt(e.dataTransfer.getData('text/plain'));
      const toIdx = i;
      if (isNaN(fromIdx) || fromIdx === toIdx) return;
      reorderQueue(fromIdx, toIdx);
    });

    list.appendChild(row);
  });
}

/* 队列项操作（服务端持久队列：DELETE/PATCH/take/reorder；消费由服务端 run.end 自动出队） */
async function removeQueueItem(idx) {
  const item = queueItems()[idx];
  if (!item) return;
  if (!item.id) {
    const hasSteer = !!state.steerText;
    if ((idx === 0 && hasSteer) || item.steer) state.steerText = null;
    else state.messageQueue.splice(idx - (hasSteer ? 1 : 0), 1);
    renderQueueList();
    updateComposer();
    return;
  }
  if (!state.session) return;
  const sid = state.session;
  try {
    const d = await api(`/api/sessions/${sid}/inbox/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    if (state.session === sid && Array.isArray(d.items)) state.inbox = d.items;
  } catch (e) {
    notify(t('send.failed', { msg: e.message }), 'error');
  }
  renderQueueList();
  updateComposer();
}

/** 取回排队消息（Take Back）：输入框为空 → 回填；已有草稿 → 不覆盖，转存 Prompt Stash */
async function takeBackQueueItem(idx) {
  const item = queueItems()[idx];
  if (!item?.id || !state.session) return;
  const sid = state.session;
  try {
    const d = await api(`/api/sessions/${sid}/inbox/${encodeURIComponent(item.id)}/take`, { method: 'POST' });
    if (state.session === sid && Array.isArray(d.items)) state.inbox = d.items;
    renderQueueList();
    updateComposer();
    const takenText = String(d.item?.text ?? item.text ?? '');
    if (!input.value.trim()) {
      input.value = takenText;
      autoResize();
      updateComposer();
      input.focus();
      notify(t('queue.taken'), 'success');
    } else {
      const st = await api('/api/stash', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: takenText, source: `session:${sid}` }),
      });
      state.stashItems = Array.isArray(st.items) ? st.items : state.stashItems;
      notify(t('queue.takenToStash'), 'info');
    }
    updateStatusText();
  } catch (e) {
    notify(t('send.failed', { msg: e.message }), 'error');
    void refreshInbox(sid);
  }
}

/* 排队消息 ↔ steer 消息互转 */
async function toSteer(idx) {
  const item = queueItems()[idx];
  if (!item || item.steer) return;
  const text = item.text;
  // 如果已有本地 steer，把旧 steer 降为排队消息（写入服务端 inbox 保留）
  if (state.steerText) {
    const prev = state.steerText;
    state.steerText = null;
    if (state.session) {
      try {
        const d = await api(`/api/sessions/${state.session}/inbox`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: prev, mode: 'queue' }),
        });
        if (Array.isArray(d.items)) state.inbox = d.items;
      } catch { /* ignore */ }
    }
  }
  if (item.id && state.session) {
    try {
      const d = await api(`/api/sessions/${state.session}/inbox/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
      if (Array.isArray(d.items)) state.inbox = d.items;
    } catch { /* 已被消费时仍尝试 steer */ }
  } else {
    const hasSteer = !!state.steerText;
    const q = idx - (hasSteer ? 1 : 0);
    state.messageQueue.splice(Math.max(0, q), 1);
  }
  state.steerText = text;
  if (state.session) {
    api(`/api/sessions/${state.session}/steer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    }).catch(() => {});
  }
  renderQueueList();
  updateComposer();
}

async function toQueue(idx) {
  const item = queueItems()[idx];
  if (!item || !item.steer) return;
  if (item.id && state.session) {
    // 服务端队列中的 steer 项 → 改回普通排队（不打断当前运行）
    try {
      const d = await api(`/api/sessions/${state.session}/inbox/${encodeURIComponent(item.id)}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'queue' }),
      });
      if (Array.isArray(d.items)) state.inbox = d.items;
    } catch { /* ignore */ }
    renderQueueList();
    updateComposer();
    return;
  }
  const text = state.steerText;
  state.steerText = null;
  if (!text) return;
  // 不调用破坏性的 /cancel，避免把当前运行的轮次直接中断：转回普通排队（服务端 inbox）
  if (state.session) {
    try {
      const d = await api(`/api/sessions/${state.session}/inbox`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, mode: 'queue' }),
      });
      if (Array.isArray(d.items)) state.inbox = d.items;
    } catch { state.messageQueue.unshift(text); }
  } else state.messageQueue.unshift(text);
  renderQueueList();
  updateComposer();
}

function reorderQueue(fromIdx, toIdx) {
  // 本地拖动排序：steerText（当前轮打断即时标记）固定在首位；服务端 inbox 按新顺序 PATCH reorder
  const items = queueItems();
  const [moved] = items.splice(fromIdx, 1);
  if (!moved) return;
  items.splice(toIdx, 0, moved);
  const first = items[0];
  if (first?.steer && !first.id) state.steerText = first.text;
  else if (first && !first.steer) state.steerText = null;
  const inboxIds = items.filter((it) => it.id).map((it) => it.id);
  const byId = new Map(state.inbox.map((it) => [it.id, it]));
  state.inbox = inboxIds.map((id) => byId.get(id)).filter(Boolean);
  if (state.session && inboxIds.length) {
    api(`/api/sessions/${state.session}/inbox/reorder`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids: inboxIds }),
    }).then((d) => { if (Array.isArray(d.items)) { state.inbox = d.items; renderQueueList(); } }).catch(() => {});
  }
  renderQueueList();
  updateComposer();
}

/* ---------------- Prompt Stash（OpenCode prompt/stash.tsx 对等） ---------------- */
function renderStashList() {
  const list = $('#stash-list');
  if (!list) return;
  list.innerHTML = '';
  const items = Array.isArray(state.stashItems) ? state.stashItems : [];
  if (!items.length) {
    list.appendChild(el('div', 'dir-empty', t('empty.sessions')));
    return;
  }
  for (const item of items) {
    const row = el('div', 'stash-item');
    row.dataset.id = item.id;
    const text = el('div', 'stash-text', item.text || '');
    row.appendChild(text);
    const when = item.timestamp ? new Date(item.timestamp).toLocaleString() : '';
    row.appendChild(el('div', 'stash-meta', when));
    const actions = el('div', 'stash-actions');
    const restore = el('button', 'secondary-button', t('stash.restore'));
    restore.type = 'button';
    restore.addEventListener('click', () => { void restoreStashItem(item); });
    actions.appendChild(restore);
    const del = el('button', 'secondary-button', t('stash.delete'));
    del.type = 'button';
    del.addEventListener('click', () => { void deleteStashItem(item.id); });
    actions.appendChild(del);
    row.appendChild(actions);
    list.appendChild(row);
  }
}
async function refreshStash() {
  try {
    const d = await api('/api/stash');
    state.stashItems = Array.isArray(d.items) ? d.items : [];
  } catch (e) {
    notify(t('send.failed', { msg: e.message }), 'error');
  }
  renderStashList();
}
function openStashModal() {
  ensureBotExpanded();
  $('#stash-modal')?.classList.remove('hidden');
  renderStashList();
  void refreshStash();
}
function closeStashModal() {
  $('#stash-modal')?.classList.add('hidden');
}
async function stashCurrentInput() {
  const text = input.value;
  if (!text.trim()) { notify(t('stash.empty'), 'info'); return; }
  try {
    const d = await api('/api/stash', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, source: state.session ? `session:${state.session}` : 'composer' }),
    });
    state.stashItems = Array.isArray(d.items) ? d.items : state.stashItems;
    input.value = '';
    autoResize();
    updateComposer();
    renderStashList();
    notify(t('stash.saved'), 'success');
  } catch (e) {
    notify(t('send.failed', { msg: e.message }), 'error');
  }
}
async function restoreStashItem(item) {
  try {
    // 不覆盖当前草稿：输入框已有内容时先把它暂存进 Stash，再恢复选中的暂存项
    if (input.value.trim()) {
      await api('/api/stash', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: input.value, source: 'draft' }),
      });
    }
    const d = await api(`/api/stash/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    state.stashItems = Array.isArray(d.items) ? d.items : [];
    input.value = String(d.item?.text ?? item.text ?? '');
    autoResize();
    updateComposer();
    input.focus();
    closeStashModal();
    notify(t('stash.restored'), 'success');
  } catch (e) {
    notify(t('send.failed', { msg: e.message }), 'error');
    void refreshStash();
  }
}
async function deleteStashItem(id) {
  try {
    const d = await api(`/api/stash/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.stashItems = Array.isArray(d.items) ? d.items : [];
    renderStashList();
  } catch (e) {
    notify(t('send.failed', { msg: e.message }), 'error');
  }
}
$('#btn-stash')?.addEventListener('click', openStashModal);
$('#btn-stash-save')?.addEventListener('click', () => { void stashCurrentInput(); });
$('#btn-close-stash')?.addEventListener('click', closeStashModal);
$('#stash-modal')?.addEventListener('click', (e) => { if (e.target === $('#stash-modal')) closeStashModal(); });

/* 运行中 Cmd/Ctrl+Enter → steer（打断，插入当前轮） */
function steerMessage(text) {
  if (!state.session) return;
  input.value = '';
  autoResize();
  // 先写入 steerText 再渲染队列与 composer，确保「↑」打断条目即时可见
  state.steerText = text;
  renderQueueList();
  updateComposer();
  api(`/api/sessions/${state.session}/steer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  }).catch(() => {
    // steer 失败（如已停）则回退为取消 + 排队（run.end 消费）
    api(`/api/sessions/${state.session}/cancel`, { method: 'POST' }).catch(() => {});
  });
}

/* 取消当前会话的运行（停止按钮 / Esc） */
function cancelCurrentRun() {
  if (state.session) {
    api(`/api/sessions/${state.session}/cancel`, { method: 'POST' }).catch(() => {});
    state.runningSessions.delete(state.session);
    state._localRunning.delete(state.session);
    // 立即停止当前 thinking/回答 的 spinner 与计时（不等 run.end——服务器 abort 处理有延迟，
    // 否则 interval 驱动的 spinner 继续转、实时耗时继续走）
    if (currentThinking) { currentThinking.finish({ stopped: true }); currentThinking = null; }
    if (currentReplyArea) closeLiveReplyArea({ streaming: false, hasResponse: false, stopped: true });
    if (currentAssistant) {
      if (currentAssistant._paintTimer) { clearTimeout(currentAssistant._paintTimer); currentAssistant._paintTimer = null; }
      currentAssistant._streaming = false;
      currentAssistant.paint();
      currentAssistant = null;
    }
    revealLastAnswer(); // 取消：残存回答也算终答，允许拷贝/重试
    currentTools.clear();
    stopRunRing();
    // 乐观清理：停止后不再自动消费待发送队列
    state.messageQueue = [];
    state.steerText = null;
    updateComposer();
    updateStatusText();
  }
}

$('#btn-send').addEventListener('click', () => {
  if (sessionRunning()) cancelCurrentRun();
  else submitComposer();
});
function openSettings() {
  closeAllComposerPops();
  ensureBotExpanded();
  refreshStatus();
  $('#settings-modal').classList.remove('hidden');
  document.body.classList.add('settings-open');
  renderShortcutsSettings();
  if (isSettingsPaneActive('pet')) void loadPetPane();
}
function closeSettings() {
  $('#settings-modal').classList.add('hidden');
  document.body.classList.remove('settings-open');
  closeMcModelEdit(); // 关闭可能打开的模型编辑弹窗
}

$('#btn-new').addEventListener('click', () => newSession().catch((e) => console.error(e)));
$('#chat-title').addEventListener('click', (e) => { e.stopPropagation(); if (state.session) showChatActions(e); });
// 修复死交互：空态工作区条点击 = 浏览切换工作目录（此前 chevron 无任何监听）
$('.hero-workspace')?.addEventListener('click', () => browseWorkspace());
$('#btn-new-brand').addEventListener('click', () => newSession().catch((e) => console.error(e)));
$('#btn-session-add').addEventListener('click', () => browseWorkspace());
$('#btn-settings').addEventListener('click', () => openSettings());
$('#btn-composer-settings').addEventListener('click', () => openSettings());
$('#composer-model').addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('#model-pop');
  if (pop.classList.contains('hidden')) openModelPop();
  else closeModelPop();
});
/* + 按钮 = 文件/图片选择器（D4：不再弹 popover）；与拖拽共用 handleAttachFiles */
$('#btn-attach').addEventListener('click', (e) => {
  e.stopPropagation();
  closeAllComposerPops();
  $('#attach-input').click();
});
$('#attach-input').addEventListener('change', (e) => {
  handleAttachFiles(e.target.files);
  e.target.value = ''; // 允许再次选择同一文件
});
/* DeepSeek 对等：深度思考开关（映射 reasoningEffort；关闭写 none，恢复上次非 none 档位或首个档位） */
$('#deep-think-toggle')?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const st = state.status || {};
  const efforts = Array.isArray(st.reasoningEffortOptions)
    ? st.reasoningEffortOptions.filter((x) => typeof x === 'string' && x && x !== 'none')
    : [];
  const active = !!(st.reasoningEffort && st.reasoningEffort !== 'none');
  let next;
  if (active) {
    state.deepThinkLast = st.reasoningEffort;
    next = 'none';
  } else {
    const prev = state.deepThinkLast;
    next = (prev && prev !== 'none' && (!efforts.length || efforts.includes(prev)))
      ? prev
      : (efforts.includes('medium') ? 'medium' : efforts[0] || st.reasoningEffort || 'medium');
  }
  try { await applySettings({ reasoningEffort: next }); }
  catch (err) { notify(t('err.settings', { msg: err.message }), 'error'); }
});
/* DeepSeek 对等：智能搜索开关（映射 web_search 工具可见性） */
$('#web-search-toggle')?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const active = state.status?.webSearch !== false;
  try { await applySettings({ webSearch: !active }); }
  catch (err) { notify(t('err.settings', { msg: err.message }), 'error'); }
});
// 粘贴（macOS ⌘V / Windows·Linux Ctrl+V，浏览器统一派发 paste 事件，无需判断平台键）：
//   剪贴板带文件（Finder/资源管理器复制的文件）或图片（截图 / 网页复制图片）→ 作为附件加入输入区；
//   纯文本/富文本 → 不拦截，走默认粘贴。与 + 按钮/拖拽共用 handleAttachFiles。
$('#input').addEventListener('paste', (e) => {
  const cd = e.clipboardData;
  if (!cd) return;
  const files = Array.from(cd.files || []);
  // 截图 / 从网页复制的图片：clipboardData.files 为空，图片在 items 里（getAsFile 转 File）
  if (!files.length) {
    for (const item of Array.from(cd.items || [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (!files.length) return; // 纯文本：保持默认粘贴行为
  e.preventDefault(); // 附加上传，不把文件路径文本粘进输入框
  handleAttachFiles(files);
});
// 拖拽（D8）：仅在拖入文件时高亮 composer 卡片，忽略页面内选区文本/队列项拖拽
{
  const card = $('#composer-card');
  let dragDepth = 0;
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
  card.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); dragDepth++; card.classList.add('drag-over'); });
  card.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); });
  card.addEventListener('dragleave', () => { if (!dragDepth) return; dragDepth--; if (dragDepth <= 0) { dragDepth = 0; card.classList.remove('drag-over'); } });
  card.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    card.classList.remove('drag-over');
    handleAttachFiles(e.dataTransfer && e.dataTransfer.files);
  });
}
$('#btn-permission').addEventListener('click', (e) => {
  e.stopPropagation();
  const pop = $('#permission-pop');
  if (pop.classList.contains('hidden')) { renderPermissionPop(); pop.classList.remove('hidden'); }
  else pop.classList.add('hidden');
  $('#model-pop').classList.add('hidden');
});

/* ---------------- 模型 / 思考级别 popover（composer 内联切换） ---------------- */
/* 思考强度配色：**不同档位不同颜色**——低档=品牌蓝（冷）→ 靛/紫 → 品红 → 最高档=橙（暖），
 * 轨道渐变按档位数在每个档位位置生成色标（i/(n-1)），任意档位数在色板上均匀插值取色。
 * thumb 光晕 / 激活刻度 / 当前值文字同步当前档位颜色（--slider-glow / --level-color）。 */
const LEVEL_COLORS = ['#4176e6', '#6366f1', '#8b5cf6', '#a855f7', '#d946ef', '#ec4899', '#f97316'];
function levelHexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
/** t∈[0,1] → 色板位置上的插值色（0=首色，1=末色） */
function lerpLevelColor(t) {
  const max = LEVEL_COLORS.length - 1;
  const pos = Math.min(max, Math.max(0, t * max));
  const i = Math.floor(pos);
  const f = pos - i;
  const a = levelHexToRgb(LEVEL_COLORS[i]);
  const b = levelHexToRgb(LEVEL_COLORS[Math.min(max, i + 1)]);
  return `rgb(${Math.round(a.r + (b.r - a.r) * f)}, ${Math.round(a.g + (b.g - a.g) * f)}, ${Math.round(a.b + (b.b - a.b) * f)})`;
}
/** 第 i 档（共 n 档）的档位色 */
const levelColor = (i, n) => lerpLevelColor(n <= 1 ? 0 : i / (n - 1));
/** 按当前 status 解析当前思考档位的档位色（与 popover 卡片一致的逻辑）；无思考级别/无选项时返回 null */
function currentLevelColor(st) {
  const efforts = Array.isArray(st && st.reasoningEffortOptions) ? st.reasoningEffortOptions.filter(Boolean) : [];
  if (!efforts.length) return null;
  const cur = (st && st.reasoningEffort) || efforts[0];
  return levelColor(Math.max(0, efforts.indexOf(cur)), efforts.length);
}
/** 整个轨道的渐变：每档一个色标（i/(n-1) 处取该档颜色） */
function levelGradient(n) {
  const stops = [];
  for (let i = 0; i < n; i++) {
    const t = n <= 1 ? 0 : i / (n - 1);
    stops.push(`${levelColor(i, n)} ${Math.round(t * 100)}%`);
  }
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

function openModelPop() {
  renderModelPop(state.status || {});
  $('#model-pop').classList.remove('hidden');
  $('#permission-pop').classList.add('hidden');
}

function closeModelPop() {
  $('#model-pop').classList.add('hidden');
}

function renderModelPop(s) {
  const pop = $('#model-pop');
  if (!pop) return;
  pop.innerHTML = '';
  const models = Array.isArray(s.models) ? s.models : [];
  const efforts = Array.isArray(s.reasoningEffortOptions) ? s.reasoningEffortOptions.filter(Boolean) : [];

  // 模型：下拉框（change 即切换）
  pop.appendChild(el('div', 'pop-head', t('model.head')));
  if (!models.length) {
    pop.appendChild(el('div', 'pop-empty', t('model.none')));
  } else {
    const sel = document.createElement('select');
    sel.className = 'pop-select';
    for (const m of models) {
      const o = document.createElement('option');
      o.value = m.name;
      o.textContent = modelLabel(m);
      o.selected = m.name === s.model;
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => {
      const v = sel.value;
      if (v === s.model) return;
      const picked = models.find((m) => m.name === v);
      // 不立即关闭：用户可能反复切换模型/思考级别；重渲染弹层以刷新新模型的思考级别选项
      applySettings({ model: v })
        .then(() => {
          renderModelPop(state.status || {});
          notify(t('notify.modelSwitched', { model: (picked ? modelLabel(picked) : v) }), 'success');
        })
        .catch((err) => {
          notify(t('err.switchModel', { msg: err.message }), 'error');
          sel.value = state.status?.model || s.model;
        });
    });
    pop.appendChild(sel);
  }

  // 思考级别：modern slider with linear gradient（动画参考：Lottie「modern-slider-with-linear-gradient」）
  // —— 多段渐变填充轨道（indigo→violet→pink + 顶部光泽）+ 发光白 thumb（呼吸光晕）+ 档位刻度点
  //     + 底部标签。交互沿用无级滑条：拖动连续不跳格、填充/thumb 跟手预览最近档位，松手吸附并
  //    播放动效（thumb 涟漪 + 标签/刻度弹跳）；选择后**不自动关闭**（用户可能反复调整模型/
  //    思考级别），点击弹层外或 Esc 才关闭。原生 range 保留为透明交互层（拖拽 / 点击跳转 /
  //    键盘方向键 / aria）。
  pop.appendChild(el('div', 'pop-sep'));
  pop.appendChild(el('div', 'pop-head', t('model.effortHead')));
  if (!efforts.length) {
    pop.appendChild(el('div', 'pop-empty', t('model.noEffort')));
  } else {
    const curEff = s.reasoningEffort || efforts[0];
    // 不显示 slider 上方的当前档位文字（.pop-val）：底部标签高亮已足够；
    // 同时避免其 pop-val-snap 弹跳动画（scale + opacity 闪烁）在卡片顶部制造「整卡晃动」观感
    const idx = Math.max(0, efforts.indexOf(curEff));
    const steps = Math.max(1, efforts.length - 1);
    // 自定义渲染层：底轨 → 渐变填充 → 刻度点 → 发光 thumb；原生 range 盖在最上层作交互层
    // 档位配色：轨道渐变按档位生成色标，光晕/刻度/当前值用当前档位颜色
    const wrap = el('div', 'slider-wrap');
    wrap.style.setProperty('--slider-grad', levelGradient(efforts.length));
    wrap.style.setProperty('--slider-glow', levelColor(idx, efforts.length));
    pop.style.setProperty('--level-color', levelColor(idx, efforts.length));
    const inner = el('div', 'slider-inner');
    inner.appendChild(el('div', 'slider-track'));
    inner.appendChild(el('div', 'slider-fill'));
    const dots = el('div', 'slider-dots');
    inner.appendChild(dots);
    const thumb = el('div', 'slider-thumb');
    inner.appendChild(thumb);
    wrap.appendChild(inner);
    const range = document.createElement('input');
    range.type = 'range';
    range.className = 'slider-input';
    range.min = '0';
    range.max = String(efforts.length - 1);
    range.step = 'any'; // 无级拖拽：拖动过程不跳格
    range.value = String(idx);
    range.setAttribute('aria-label', t('model.effortHead'));
    wrap.appendChild(range);
    pop.appendChild(wrap);
    // 档位刻度点（视觉指示；点击直达走底部标签——交互层盖住轨道）
    efforts.forEach((_, i) => {
      const dot = el('span', 'slider-dot');
      dot.style.left = efforts.length === 1 ? '50%' : `calc(var(--pad) + (100% - 2 * var(--pad)) * ${i} / ${steps})`;
      if (i === idx) dot.classList.add('active'); // 初始高亮当前档位
      dots.appendChild(dot);
    });
    const ticks = el('div', 'pop-ticks');
    efforts.forEach((t, i) => {
      const sp = el('span', null, t);
      if (i === idx) sp.classList.add('active'); // 初始高亮当前档位
      sp.style.left = efforts.length === 1 ? '50%' : `calc(var(--pad) + (100% - 2 * var(--pad)) * ${i} / ${steps})`; // 与刻度点同 x：端点标签 none/max 对齐滑块两端
      sp.addEventListener('click', () => { // 点刻度直达该档
        range.value = String(i);
        range.dispatchEvent(new Event('change'));
      });
      ticks.appendChild(sp);
    });
    pop.appendChild(ticks);
    let applied = idx;
    const setFill = (pos) => wrap.style.setProperty('--fill', String((pos / steps) * 100));
    const nearestIdx = () => Math.min(efforts.length - 1, Math.max(0, Math.round(Number(range.value))));
    // 标签 + 刻度点高亮；animate=true 时给刚激活的标签/刻度点缩放弹跳（重触发 .pop 动画）
    const setTicks = (pos, animate) => {
      ticks.querySelectorAll('span').forEach((sp, i) => {
        const on = i === pos;
        sp.classList.toggle('active', on);
        if (on && animate) { sp.classList.remove('pop'); void sp.offsetWidth; sp.classList.add('pop'); }
      });
      dots.querySelectorAll('span').forEach((d, i) => {
        const on = i === pos;
        d.classList.toggle('active', on);
        if (on && animate) { d.classList.remove('pop'); void d.offsetWidth; d.classList.add('pop'); }
      });
      // 档位颜色同步：thumb 光晕 + 当前值/激活刻度文字颜色 = 当前档位色
      const c = levelColor(pos, efforts.length);
      wrap.style.setProperty('--slider-glow', c);
      pop.style.setProperty('--level-color', c);
    };
    // 重触发单次 CSS 动画（刻度/标签弹跳）
    setFill(idx);
    // 拖动中：填充/thumb 跟手（dragging 时 CSS 无过渡）+ 预览吸附档位标签 + 高亮（不弹跳）
    range.addEventListener('input', () => {
      wrap.classList.add('dragging');
      const pos = nearestIdx();
      setFill(pos);
      setTicks(pos, false);
    });
    // 松手：吸附最近档位并生效；播放动效（刻度/标签弹跳），弹层保持打开
    range.addEventListener('change', () => {
      const pos = nearestIdx();
      const v = efforts[pos];
      range.value = String(pos); // 吸附
      wrap.classList.remove('dragging');
      setFill(pos);
      setTicks(pos, true);
      if (!v) return;
      // 不再 replay(thumb, 'snap')：旧涟漪动画会在 max 时于 slider 右端闪出上下贯穿的光环（“切 max 整卡抖动”）
      if (pos === applied) return;
      applySettings({ reasoningEffort: v })
        .then(() => { applied = pos; }) // 不关闭：用户可能反复调整思考级别，点弹层外才关闭
        .catch((err) => {
          notify(t('err.settings', { msg: err.message }), 'error');
          range.value = String(applied);
          wrap.classList.remove('dragging');
          setFill(applied); setTicks(applied, false);
        });
    });
  }
  // 上下文窗口：默认（跟随模型）+ 256K/400K/512K/750K/1000K 档位滑条（与思考级别同交互：
  // 拖动跟手预览、松手吸附生效、不自动关闭；单蓝色系，与档位配色的思考滑条区分）
  pop.appendChild(el('div', 'pop-sep'));
  pop.appendChild(el('div', 'pop-head', t('model.contextHead')));
  {
    const stops = [
      { v: null, label: t('provider.defaultBadge') },
      { v: 256000, label: '256K' },
      { v: 400000, label: '400K' },
      { v: 512000, label: '512K' },
      { v: 750000, label: '750K' },
      { v: 1000000, label: '1000K' },
    ];
    const cur = s.contextOverride && typeof s.contextLimit === 'number' ? s.contextLimit : null;
    let idx = stops.findIndex((x) => x.v === cur);
    if (idx < 0 && cur != null) {
      // 手动值不在档位上（配置文件手写）：就近显示，改动后吸附到档位
      let best = 0, bestD = Infinity;
      stops.forEach((x, i) => {
        if (x.v == null) return;
        const d = Math.abs(x.v - cur);
        if (d < bestD) { bestD = d; best = i; }
      });
      idx = best;
    }
    if (idx < 0) idx = 0;
    const steps = stops.length - 1;
    const wrap = el('div', 'slider-wrap');
    wrap.style.setProperty('--slider-grad', 'linear-gradient(90deg, #4176e6 0%, #6366f1 100%)');
    wrap.style.setProperty('--slider-glow', '#4176e6');
    const inner = el('div', 'slider-inner');
    inner.appendChild(el('div', 'slider-track'));
    inner.appendChild(el('div', 'slider-fill'));
    const dots = el('div', 'slider-dots');
    inner.appendChild(dots);
    inner.appendChild(el('div', 'slider-thumb'));
    wrap.appendChild(inner);
    const range = document.createElement('input');
    range.type = 'range';
    range.className = 'slider-input';
    range.min = '0';
    range.max = String(steps);
    range.step = '1';
    range.value = String(idx);
    range.setAttribute('aria-label', t('model.contextHead'));
    wrap.appendChild(range);
    pop.appendChild(wrap);
    stops.forEach((x, i) => {
      const dot = el('span', 'slider-dot');
      dot.style.left = `calc(var(--pad) + (100% - 2 * var(--pad)) * ${i} / ${steps})`;
      if (i === idx) dot.classList.add('active');
      dots.appendChild(dot);
    });
    const ticks = el('div', 'pop-ticks');
    stops.forEach((x, i) => {
      const sp = el('span', null, x.label);
      if (i === idx) sp.classList.add('active');
      sp.style.left = `calc(var(--pad) + (100% - 2 * var(--pad)) * ${i} / ${steps})`;
      sp.addEventListener('click', () => {
        range.value = String(i);
        range.dispatchEvent(new Event('change'));
      });
      ticks.appendChild(sp);
    });
    pop.appendChild(ticks);
    let applied = idx;
    const setFill = (pos) => wrap.style.setProperty('--fill', String((pos / steps) * 100));
    const setTicks = (pos, animate) => {
      ticks.querySelectorAll('span').forEach((sp, i) => {
        const on = i === pos;
        sp.classList.toggle('active', on);
        if (on && animate) { sp.classList.remove('pop'); void sp.offsetWidth; sp.classList.add('pop'); }
      });
      dots.querySelectorAll('span').forEach((d, i) => {
        const on = i === pos;
        d.classList.toggle('active', on);
        if (on && animate) { d.classList.remove('pop'); void d.offsetWidth; d.classList.add('pop'); }
      });
    };
    setFill(idx);
    range.addEventListener('input', () => {
      wrap.classList.add('dragging');
      const pos = Math.min(steps, Math.max(0, Math.round(Number(range.value))));
      setFill(pos);
      setTicks(pos, false);
    });
    range.addEventListener('change', () => {
      const pos = Math.min(steps, Math.max(0, Math.round(Number(range.value))));
      range.value = String(pos);
      wrap.classList.remove('dragging');
      setFill(pos);
      setTicks(pos, true);
      if (pos === applied) return;
      const v = stops[pos].v;
      applySettings({ contextLimit: v === null ? null : v })
        .then(() => { applied = pos; })
        .catch((err) => {
          notify(t('err.settings', { msg: err.message }), 'error');
          range.value = String(applied);
          wrap.classList.remove('dragging');
          setFill(applied); setTicks(applied, false);
        });
    });
  }
}

/* 代码块拷贝按钮（markdown-renderer 输出 .md-code-copy，委托处理点击：复制代码正文） */
document.addEventListener('click', (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('.md-code-copy') : null;
  if (!btn) return;
  const block = btn.closest('.md-code-block');
  const codeEl = block && block.querySelector('pre code');
  if (codeEl) copyText(codeEl.textContent);
});

/* 点击 popover 外关闭（统一处理所有 composer 相关 pop 与 / @ 浮层） */
document.addEventListener('click', (e) => {
  const target = e.target;
  // 统一关闭逻辑：若点击不在任何 pop/触发器内则全关
  const pops = ['#model-pop', '#permission-pop'];
  const triggers = ['#composer-model', '#btn-permission', '#btn-attach'];
  const hitPop = pops.some((sel) => { const n = $(sel); return n && n.contains(target); });
  const hitTrig = triggers.some((sel) => { const n = $(sel); return n && n.contains(target); });
  if (!hitPop && !hitTrig) closeAllComposerPops();
  if (cmdPalette && !cmdPalette.classList.contains('hidden') && !cmdPalette.contains(target) && target !== input) {
    cmdPalette.classList.add('hidden');
  }
  if (mentionPop && !mentionPop.classList.contains('hidden') && !mentionPop.contains(target) && target !== input) {
    closeMentionPop();
  }
});
$('#btn-close-settings').addEventListener('click', () => {
  closeSettings();
});
$('#settings-modal').addEventListener('click', (e) => {
  if (e.target === $('#settings-modal')) {
    closeSettings();
  }
});

/* 设置弹窗：左侧分类 → 右侧详情 */
document.querySelectorAll('.settings-nav-item').forEach((item) => {
  item.addEventListener('click', () => {
    document.querySelectorAll('.settings-nav-item').forEach((n) => n.classList.toggle('active', n === item));
    const pane = item.dataset.pane;
    document.querySelectorAll('#settings-modal .settings-pane').forEach((p) => p.classList.toggle('active', p.dataset.pane === pane));
    // 宠物/MCP/技能/插件页懒加载（打开即刷新，其它页不受影响）
    if (pane === 'pet') void loadPetPane();
    else if (pane === 'mcp') loadMcpPane();
    else if (pane === 'skills') loadSkillPane();
    else if (pane === 'plugins') loadPluginPane();
  });
});
$('#btn-export-history')?.addEventListener('click', () => { void exportHistoryZip(); });
$('#btn-import-history')?.addEventListener('click', () => { $('#history-import-file')?.click(); });
$('#history-import-file')?.addEventListener('change', (e) => {
  const input = e.target;
  const file = input?.files?.[0];
  if (input) input.value = '';
  if (file) void importHistoryZip(file);
});

/* ---------------- 设置 · MCP/技能页（可视化管理：列表 + 增删 + 重连/登录 + 新建） ---------------- */
let mcpServers = []; // GET /api/mcp 缓存（含连接状态与工具/资源/提示词）
let mcpSel = null;   // 当前选中服务器名
let skillList = [];  // GET /api/skills 缓存

async function loadMcpPane() {
  const chips = $('#mcp-chips');
  if (!chips) return;
  try {
    const d = await api('/api/mcp');
    mcpServers = Array.isArray(d.servers) ? d.servers : [];
    if (!mcpServers.some((s) => s.name === mcpSel)) mcpSel = mcpServers.length ? mcpServers[0].name : null;
    renderMcpChips();
    renderMcpDetail();
    const c = $('#mcp-count');
    if (c) c.textContent = t('mcp.count', { n: mcpServers.length });
    const empty = $('#mcp-empty');
    if (empty) empty.classList.toggle('hidden', mcpServers.length > 0);
  } catch (e) { notify(e.message, 'error'); }
}

/** MCP 服务器 chips（模型配置 provider chips 同风格：名 + 工具数 + ✕ 删除） */
function renderMcpChips() {
  const box = $('#mcp-chips');
  if (!box) return;
  box.innerHTML = '';
  mcpServers.forEach((s) => {
    const b = el('button', 'mc-chip' + (mcpSel === s.name ? ' active' : ''));
    b.type = 'button';
    b.dataset.server = s.name;
    b.appendChild(el('span', 'mc-chip-name', s.name));
    b.appendChild(el('span', 'mc-chip-count', String((s.tools || []).length)));
    const del = el('span', 'mc-chip-del', '✕');
    del.dataset.del = s.name;
    del.title = t('mcp.confirmDelete', { name: s.name });
    b.appendChild(del);
    box.appendChild(b);
  });
}
$('#mcp-chips')?.addEventListener('click', async (e) => {
  const target = e.target;
  const del = target.closest ? target.closest('.mc-chip-del') : null;
  if (del) {
    const name = del.dataset.del;
    if (!(await uiConfirm(t('mcp.confirmDelete', { name })))) return;
    mcpAction('remove', { name });
    return;
  }
  const chip = target.closest ? target.closest('.mc-chip') : null;
  if (!chip) return;
  mcpSel = chip.dataset.server ?? '';
  renderMcpChips();
  renderMcpDetail();
});

/** 选中服务器详情（类型/端点 + 工具/资源/提示词 + 登录） */
function renderMcpDetail() {
  const box = $('#mcp-detail');
  if (!box) return;
  const s = mcpServers.find((x) => x.name === mcpSel) || null;
  if (!s) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = '';
  const group = el('div', 'settings-group');
  const addRow = (title, right) => {
    const r = el('div', 'setting-row');
    const info = el('div', 'setting-info');
    info.appendChild(el('h4', null, title));
    r.appendChild(info);
    if (right) r.appendChild(right);
    group.appendChild(r);
  };
  // 类型行：状态徽标 + 端点 + 登录（HTTP）
  const badge = el('span', 'mc-badge ' + (!s.connected ? 'off' : s.type === 'http' ? 'http' : 'std'),
    !s.connected ? t('mcp.unconnected') : t(s.type === 'http' ? 'mcp.http' : 'mcp.stdio'));
  const endWrap = el('div', 'about-value');
  endWrap.appendChild(badge);
  const endpoint = s.type === 'http' ? (s.url || '') : [s.command].concat(s.args || []).filter(Boolean).join(' ');
  if (endpoint) endWrap.appendChild(el('code', 'mono-value', endpoint));
  if (s.type === 'http') {
    const login = el('button', 'secondary-button', t('mcp.login'));
    login.type = 'button';
    login.addEventListener('click', () => mcpAction('login', { name: s.name }));
    endWrap.appendChild(login);
  }
  addRow(s.name + (s.hasInstructions ? ' · instructions ✓' : ''), endWrap);
  const tools = s.tools || [];
  if (tools.length) addRow(`${t('mcp.tools')} · ${tools.length}`, el('div', 'mcp-kv', tools.slice(0, 30).join(', ') + (tools.length > 30 ? ' …' : '')));
  // 结果区（点击资源/提示词后加载内容进这里，复用 fetch-result 框样式）
  const resultBox = el('div', 'fetch-result hidden');
  const showResult = (title, text) => {
    resultBox.innerHTML = '';
    resultBox.appendChild(el('div', 'mcp-kv', title));
    const pre = el('pre', 'cmd-output');
    pre.textContent = text;
    resultBox.appendChild(pre);
    resultBox.classList.remove('hidden');
  };
  const res = s.resources || [];
  if (res.length) {
    const list = el('div', 'mcp-links');
    res.slice(0, 10).forEach((r) => {
      const b = el('button', 'mcp-link', r.uri);
      b.type = 'button';
      b.title = r.name || r.uri;
      b.addEventListener('click', async () => {
        showResult(`${s.name} · ${r.uri}`, t('provider.fetching'));
        try {
          const d = await api('/api/mcp/resource', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: s.name, uri: r.uri }),
          });
          showResult(`${s.name} · ${d.uri}${d.mimeType ? `（${d.mimeType}）` : ''}${d.truncated ? '（前 40 行）' : ''}`, d.text || t('tool.noOutput'));
        } catch (e) { notify(e.message, 'error'); resultBox.classList.add('hidden'); }
      });
      list.appendChild(b);
    });
    if (res.length > 10) list.appendChild(el('div', 'mcp-kv', `… +${res.length - 10}`));
    addRow(`${t('mcp.resources')} · ${res.length}`, list);
  }
  const prompts = s.prompts || [];
  if (prompts.length) {
    const list = el('div', 'mcp-links');
    prompts.forEach((x) => {
      const b = el('button', 'mcp-link', x.name + (x.description ? ` — ${x.description}` : ''));
      b.type = 'button';
      b.addEventListener('click', async () => {
        showResult(`${s.name} · ${x.name}`, t('provider.fetching'));
        try {
          const d = await api('/api/mcp/prompt', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: s.name, prompt: x.name }),
          });
          showResult(`${s.name} · ${d.name}${d.description ? `（${d.description}）` : ''}`,
            (d.messages || []).map((m) => `${m.role}: ${m.text}`).join('\n\n') || t('tool.noOutput'));
        } catch (e) { notify(e.message, 'error'); resultBox.classList.add('hidden'); }
      });
      list.appendChild(b);
    });
    addRow(`${t('mcp.prompts')} · ${prompts.length}`, list);
  }
  box.appendChild(group);
  box.appendChild(resultBox);
}

/** MCP 写操作（add/remove/login/install/reconnect）：落盘 + 重连 + 刷列表/状态 */
async function mcpAction(action, body) {
  try {
    const r = await api('/api/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, ...(body || {}) }),
    });
    if (action === 'reconnect') notify(t('mcp.reconnected', { n: r.tools ?? 0 }), 'success');
    else notify(r.message || r.persistMessage || t('notify.saved'), 'success');
    await loadMcpPane();
    await refreshStatus().catch(() => {});
  } catch (e) { notify(e.message, 'error'); }
}
$('#btn-mcp-reconnect').addEventListener('click', (e) => withBusy(e.currentTarget, () => mcpAction('reconnect', {})));
$('#btn-mcp-add').addEventListener('click', (e) => withBusy(e.currentTarget, async () => {
  const name = $('#mcp-name').value.trim();
  const text = $('#mcp-text').value.trim();
  if (!name || !text) { notify(t('mcp.addHint'), 'error'); return; }
  try {
    const r = await api('/api/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'add', name, text,
        approval: $('#mcp-approval').value || undefined,
        enabledTools: $('#mcp-enabled').value.trim() || undefined,
        disabledTools: $('#mcp-disabled').value.trim() || undefined,
      }),
    });
    notify(r.persistMessage || t('notify.saved'), 'success');
    $('#mcp-name').value = '';
    $('#mcp-text').value = '';
    $('#mcp-enabled').value = '';
    $('#mcp-disabled').value = '';
    mcpSel = name;
    await loadMcpPane();
    await refreshStatus().catch(() => {});
  } catch (err) { notify(err.message, 'error'); }
}));
$('#btn-mcp-install').addEventListener('click', (e) => withBusy(e.currentTarget, async () => {
  const id = $('#mcp-install-id').value.trim();
  if (!id) return;
  try {
    const r = await api('/api/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'install', id }),
    });
    notify(r.message || t('notify.saved'), 'success');
    $('#mcp-install-id').value = '';
    if (r.name) mcpSel = r.name;
    await loadMcpPane();
    await refreshStatus().catch(() => {});
  } catch (err) { notify(err.message, 'error'); }
}));

/** 设置 · 技能列表（名 + 来源/行为徽标 + 描述，点击查看走 /skill show 面板） */
async function loadSkillPane() {
  const list = $('#skill-list');
  if (!list) return;
  try {
    const d = await api('/api/skills');
    skillList = Array.isArray(d.skills) ? d.skills : [];
    list.innerHTML = '';
    skillList.forEach((s) => {
      const r = el('div', 'setting-row');
      const info = el('div', 'setting-info');
      const h = el('h4', null, s.name);
      const badges = el('span', 'skill-badges');
      if (s.global) badges.appendChild(el('span', 'mc-badge std', t('skill.global')));
      if (s.manual) badges.appendChild(el('span', 'mc-badge off', t('skill.manual')));
      if (s.subagent) badges.appendChild(el('span', 'mc-badge http', t('skill.subagent')));
      h.appendChild(badges);
      info.appendChild(h);
      if (s.description) info.appendChild(el('p', null, s.description));
      r.appendChild(info);
      const actions = el('div', 'about-value');
      const view = el('button', 'secondary-button', t('skill.show'));
      view.type = 'button';
      view.addEventListener('click', () => runSlashCommand('/skill show ' + s.name));
      actions.appendChild(view);
      const del = el('button', 'secondary-button danger', t('skill.delete'));
      del.type = 'button';
      del.addEventListener('click', async () => {
        if (!(await uiConfirm(t('skill.confirmDelete', { name: s.name })))) return;
        try {
          await api(`/api/skills/${encodeURIComponent(s.name)}`, { method: 'DELETE' });
          notify(t('notify.saved'), 'success');
          await loadSkillPane();
        } catch (e) { notify(e.message, 'error'); }
      });
      actions.appendChild(del);
      r.appendChild(actions);
      list.appendChild(r);
    });
    const c = $('#skill-count');
    if (c) c.textContent = t('skill.count', { n: skillList.length });
    const empty = $('#skill-empty');
    if (empty) empty.classList.toggle('hidden', skillList.length > 0);
    list.classList.toggle('hidden', skillList.length === 0);
  } catch (e) { notify(e.message, 'error'); }
}
$('#btn-skill-refresh').addEventListener('click', () => loadSkillPane());

/* ---------------- 设置 · 插件页（2026-09 PLG：列表 + 安装/启停/删除） ---------------- */
let pluginList = [];
async function loadPluginPane() {
  const list = $('#plugin-list');
  if (!list) return;
  try {
    const d = await api('/api/plugins');
    pluginList = Array.isArray(d.plugins) ? d.plugins : [];
    list.innerHTML = '';
    pluginList.forEach((p) => {
      const r = el('div', 'setting-row');
      const info = el('div', 'setting-info');
      const h = el('h4', null, `${p.name}${p.version ? `@${p.version}` : ''}`);
      const badges = el('span', 'skill-badges');
      badges.appendChild(el('span', `mc-badge ${p.enabled ? 'std' : 'off'}`, p.enabled ? t('plugin.enabled') : t('plugin.disabled')));
      h.appendChild(badges);
      info.appendChild(h);
      if (p.description) info.appendChild(el('p', null, p.description));
      if (p.hooks && p.hooks.length) info.appendChild(el('p', 'plugin-meta', t('plugin.hooks', { list: p.hooks.join('、') })));
      if (p.mcpServers && p.mcpServers.length) info.appendChild(el('p', 'plugin-meta', t('plugin.mcp', { list: p.mcpServers.join('、') })));
      r.appendChild(info);
      const actions = el('div', 'about-value');
      const toggle = el('button', 'secondary-button', p.enabled ? t('plugin.disable') : t('plugin.enable'));
      toggle.type = 'button';
      toggle.addEventListener('click', () => withBusy(toggle, async () => {
        try {
          await api('/api/plugins', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: p.enabled ? 'disable' : 'enable', name: p.name }),
          });
          notify(t('notify.saved'), 'success');
          await loadPluginPane();
        } catch (e) { notify(e.message, 'error'); }
      }));
      actions.appendChild(toggle);
      const del = el('button', 'secondary-button danger', t('plugin.remove'));
      del.type = 'button';
      del.addEventListener('click', async () => {
        if (!(await uiConfirm(t('plugin.removeConfirm', { name: p.name })))) return;
        await withBusy(del, async () => {
          try {
            await api('/api/plugins', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'remove', name: p.name }),
            });
            notify(t('plugin.removed', { name: p.name }), 'success');
            await loadPluginPane();
          } catch (e) { notify(e.message, 'error'); }
        });
      });
      actions.appendChild(del);
      r.appendChild(actions);
      list.appendChild(r);
    });
    const c = $('#plugin-count');
    if (c) c.textContent = t('plugin.count', { n: pluginList.length });
    const empty = $('#plugin-empty');
    if (empty) empty.classList.toggle('hidden', pluginList.length > 0);
    list.classList.toggle('hidden', pluginList.length === 0);
  } catch (e) { notify(e.message, 'error'); }
}
$('#btn-plugin-refresh').addEventListener('click', () => loadPluginPane());
$('#btn-plugin-install').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  const input = $('#plugin-src');
  const src = (input?.value || '').trim();
  if (!src) return;
  if (!(await uiConfirm(t('plugin.installConfirm', { src })))) return;
  await withBusy(btn, async () => {
    try {
      const r = await api('/api/plugins', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'install', source: src }),
      });
      notify(r.message || t('plugin.installed', { name: r.name || src }), 'success');
      if (input) input.value = '';
      await loadPluginPane();
    } catch (err) { notify(err.message, 'error'); }
  });
});
/* 技能 registry 检索安装（npx skills find/add；结果行直装） */
$('#btn-skill-find').addEventListener('click', (e) => withBusy(e.currentTarget, async () => {
  const q = $('#skill-find-q').value.trim();
  if (!q) return;
  const box = $('#skill-find-results');
  box.innerHTML = '';
  box.appendChild(el('div', 'dir-empty', t('provider.fetching')));
  try {
    const d = await api('/api/skills/find', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ q }),
    });
    box.innerHTML = '';
    if (!d.results.length) { box.appendChild(el('div', 'dir-empty', t('provider.noMatch'))); return; }
    d.results.forEach((r) => {
      const row = el('div', 'mcp-add-row');
      row.appendChild(el('div', 'mcp-kv', r));
      const add = el('button', 'primary-button', t('mcp.install'));
      add.type = 'button';
      add.addEventListener('click', () => withBusy(add, async () => {
        const id = String(r).split(/\s+/)[0] ?? '';
        const at = id.indexOf('@');
        const repo = at >= 0 ? id.slice(0, at) : id;
        const skill = at >= 0 ? id.slice(at + 1) : undefined;
        if (!repo) return;
        try {
          const res = await api('/api/skills/install', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ repo, skill }),
          });
          notify(res.message || t('notify.saved'), 'success');
          await loadSkillPane();
        } catch (err) { notify(err.message, 'error'); }
      }));
      row.appendChild(add);
      box.appendChild(row);
    });
  } catch (err) {
    box.innerHTML = '';
    box.appendChild(el('div', 'dir-empty', t('provider.errFetch', { msg: err.message })));
  }
}));
$('#skill-find-q').addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') { e.preventDefault(); $('#btn-skill-find').click(); }
});
/* 新建技能弹窗（头部与刷新并排；回车确认，Esc/遮罩/取消关闭） */
function openSkillCreate() {
  const inp = $('#skill-name');
  if (inp) inp.value = '';
  const desc = $('#skill-desc');
  if (desc) desc.value = '';
  $('#skill-create-modal').classList.remove('hidden');
  if (inp) setTimeout(() => inp.focus(), 0);
}
function closeSkillCreate() { $('#skill-create-modal').classList.add('hidden'); }
$('#btn-skill-create').addEventListener('click', openSkillCreate);
$('#btn-close-skill-create').addEventListener('click', closeSkillCreate);
$('#btn-skill-cancel').addEventListener('click', closeSkillCreate);
$('#skill-create-modal').addEventListener('click', (e) => { if (e.target === $('#skill-create-modal')) closeSkillCreate(); });
[$('#skill-name'), $('#skill-desc')].forEach((n) => n && n.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter') { e.preventDefault(); $('#btn-skill-create-confirm').click(); }
}));
$('#btn-skill-create-confirm').addEventListener('click', (e) => withBusy(e.currentTarget, async () => {
  const name = $('#skill-name').value.trim();
  const description = $('#skill-desc').value.trim();
  if (!name) { notify(t('skill.namePh'), 'error'); return; }
  try {
    await api('/api/skills/create', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, description }),
    });
    notify(t('notify.saved'), 'success');
    closeSkillCreate();
    await loadSkillPane();
  } catch (err) { notify(err.message, 'error'); }
}));
$('#set-plan').addEventListener('change', (e) => {
  const next = e.target.checked;
  state.planMode = next;
  $('#plan-mode').checked = next;
  updateComposer();
  applySettings({ planMode: next }).catch((err) => {
    e.target.checked = !next;
    state.planMode = !next;
    $('#plan-mode').checked = !next;
    updateComposer();
    notify(t('err.settings', { msg: err.message }), 'error');
  });
});
$('#set-auto-review').addEventListener('change', (e) => {
  const next = e.target.checked;
  applySettings({ autoReview: next })
    .then(() => notify(next ? t('settings.autoReview') : t('settings.autoReviewShort'), 'success'))
    .catch((err) => {
      e.target.checked = !next;
      notify(t('err.settings', { msg: err.message }), 'error');
    });
});
// 成本展示开关（状态行 #composer-cost + 回合 footer 成本段/单价行；即时生效 + 持久化）
$('#set-show-cost').addEventListener('change', (e) => {
  const next = e.target.checked;
  applySettings({ showCost: next })
    .then(() => { if (state.status) state.status.showCost = next; updateComposer(); })
    .catch((err) => {
      e.target.checked = !next;
      notify(t('err.settings', { msg: err.message }), 'error');
    });
});
/** 成本展示是否开启（默认开；配置 showCost=false 关闭） */
function showCostOn() { return state.status?.showCost !== false; }

// 系统通知开关：开启时请求浏览器/桌面通知权限并持久化到 localStorage；拒绝/不支持回退
$('#set-system-notifications')?.addEventListener('change', (e) => {
  const next = e.target.checked;
  const persist = (on) => {
    state.systemNotifications = on;
    try { localStorage.setItem(SYSTEM_NOTIFY_KEY, on ? '1' : '0'); } catch { /* ignore */ }
    updateSystemNotifyCheckbox();
  };
  if (!next) {
    persist(false);
    notify(t('notif.systemDisabled'), 'info');
    return;
  }
  if (!systemNotificationSupported()) {
    persist(false);
    notify(t('notif.systemUnsupported'), 'error');
    return;
  }
  const finish = (result) => {
    if (result === 'granted') {
      persist(true);
      notify(t('notif.systemEnabled'), 'success');
    } else {
      persist(false);
      notify(t('notif.systemDenied'), 'error');
    }
  };
  const perm = systemNotificationPermission();
  if (perm === 'granted' || perm === 'denied') { finish(perm); return; }
  try {
    const req = window.Notification.requestPermission();
    if (req && typeof req.then === 'function') req.then(finish).catch(() => finish('denied'));
    else finish(systemNotificationPermission());
  } catch {
    finish('denied');
  }
});

/* ---------------- 设置 · 宠物页 ---------------- */
const BUILTIN_PET_IDS = new Set(['omni', 'omni-dog']);
function isSettingsPaneActive(pane) {
  return !$('#settings-modal')?.classList.contains('hidden')
    && $(`#settings-modal .settings-pane[data-pane="${pane}"]`)?.classList.contains('active');
}
function updatePetSkinActions(select) {
  const del = $('#btn-pet-delete');
  if (!del || !select) return;
  const builtIn = !select.value || BUILTIN_PET_IDS.has(select.value);
  del.disabled = builtIn;
  del.classList.toggle('hidden', builtIn);
}
function renderPetPane(snap) {
  const on = $('#set-pet-enabled');
  const select = $('#set-pet-select');
  if (!on || !select) return;
  const settings = snap?.settings || {};
  const pets = Array.isArray(snap?.pets) ? snap.pets : [];
  on.checked = settings.enabled === true;
  select.innerHTML = '';
  for (const p of pets) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    select.appendChild(opt);
  }
  const selected = settings.selected || 'omni-dog';
  if (pets.some((p) => p.id === selected)) select.value = selected;
  select.dataset.prev = select.value;
  updatePetSkinActions(select);
}
async function loadPetPane() {
  const rowDesktop = $('#row-desktop-pet');
  const desktopToggle = $('#set-desktop-pet-enabled');
  if (desktop?.setPetEnabled && desktop?.desktopInfo) {
    rowDesktop?.classList.remove('hidden');
    if (desktopToggle) {
      desktop.desktopInfo().then((info) => {
        desktopToggle.checked = info.petEnabled !== false;
      }).catch(() => {});
    }
  } else {
    rowDesktop?.classList.add('hidden');
  }
  try {
    const snap = await api('/api/pet');
    renderPetPane(snap);
  } catch (err) {
    notify(err.message, 'error');
  }
}
async function savePetSettings(patch) {
  const snap = await api('/api/pet/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  });
  renderPetPane(snap);
  petWidget?.refresh();
  return snap;
}
$('#set-pet-enabled')?.addEventListener('change', (e) => {
  const next = e.target.checked;
  savePetSettings({ enabled: next })
    .then(() => notify(t('notify.saved'), 'success'))
    .catch((err) => {
      e.target.checked = !next;
      notify(err.message, 'error');
    });
});
$('#set-pet-select')?.addEventListener('change', (e) => {
  const prev = e.target.dataset.prev || 'omni-dog';
  const next = e.target.value;
  updatePetSkinActions(e.target);
  savePetSettings({ selected: next })
    .then(() => { notify(t('notify.saved'), 'success'); })
    .catch((err) => {
      e.target.value = prev;
      updatePetSkinActions(e.target);
      notify(err.message, 'error');
    });
});
$('#btn-pet-delete')?.addEventListener('click', async () => {
  const select = $('#set-pet-select');
  const id = select?.value;
  if (!id || BUILTIN_PET_IDS.has(id)) return;
  const label = select.options[select.selectedIndex]?.textContent || id;
  if (!(await uiConfirm(t('pet.confirmDelete', { name: label })))) return;
  try {
    await api(`/api/pet/assets/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await loadPetPane();
    petWidget?.refresh();
    notify(t('notify.saved'), 'success');
  } catch (err) {
    notify(err.message, 'error');
  }
});
$('#btn-pet-import')?.addEventListener('click', () => {
  $('#set-pet-file')?.click();
});
$('#set-pet-file')?.addEventListener('change', async (e) => {
  const inputFile = e.target;
  const file = inputFile.files?.[0];
  if (!file) return;
  try {
    if (file.size > 20 * 1024 * 1024) throw new Error(t('pet.errSize'));
    const im = await createImageBitmap(file);
    const valid = im.width === 1536 && [1872, 2288].includes(im.height);
    im.close();
    if (!valid) throw new Error(t('pet.errDimensions'));
    const dataUrl = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(new Error(r.error?.message || 'Read failed'));
      r.readAsDataURL(file);
    });
    const imported = await api('/api/pet/import', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: file.name.replace(/\.[^.]+$/, ''), dataUrl }),
    });
    await savePetSettings({ selected: imported.id });
    notify(t('notify.saved'), 'success');
  } catch (err) {
    notify(err.message, 'error');
  } finally {
    inputFile.value = '';
  }
});
$('#set-desktop-pet-enabled')?.addEventListener('change', (e) => {
  if (!desktop?.setPetEnabled) return;
  const next = e.target.checked;
  desktop.setPetEnabled(next)
    .then(() => notify(t('notify.saved'), 'success'))
    .catch((err) => {
      e.target.checked = !next;
      notify(err.message, 'error');
    });
});

/* 设置 · 通用并发滑条（复用输入区 slider 结构：1..16 档，拖动跟手、松手吸附落盘） */
const CC_MIN = 1, CC_MAX = 16;
const ccFillOf = (v) => ((Math.max(CC_MIN, Math.min(CC_MAX, v)) - CC_MIN) / (CC_MAX - CC_MIN)) * 100;
/** 并发滑条全量同步（填充/thumb/刻度/读数；range 值幂等回写，拖动中调用无跳变） */
function updateConcurrencySlider(v) {
  const n = Math.max(CC_MIN, Math.min(CC_MAX, parseInt(v) || 3));
  const wrap = $('#cc-slider');
  if (wrap) wrap.style.setProperty('--fill', String(ccFillOf(n)));
  const range = $('#set-concurrency');
  if (range) range.value = String(n);
  const dots = $('#cc-dots');
  if (dots) dots.querySelectorAll('.slider-dot').forEach((d, i) => d.classList.toggle('active', i === n - CC_MIN));
  const ticks = $('#cc-ticks');
  if (ticks) ticks.querySelectorAll('span').forEach((sp) => sp.classList.toggle('active', sp.dataset.v === String(n)));
  const val = $('#cc-val');
  if (val) val.textContent = String(n);
}
function initConcurrencySlider() {
  const range = $('#set-concurrency');
  if (!range || range.dataset.init) return;
  range.dataset.init = '1';
  const steps = CC_MAX - CC_MIN;
  const dots = $('#cc-dots');
  if (dots) {
    for (let i = 0; i <= steps; i++) {
      const d = el('span', 'slider-dot');
      d.style.left = `calc(var(--pad) + (100% - 2 * var(--pad)) * ${i} / ${steps})`;
      dots.appendChild(d);
    }
  }
  const ticks = $('#cc-ticks');
  if (ticks) {
    [CC_MIN, CC_MAX].forEach((v) => {
      const i = v - CC_MIN;
      const sp = el('span', null, String(v));
      sp.style.left = `calc(var(--pad) + (100% - 2 * var(--pad)) * ${i} / ${steps})`;
      sp.dataset.v = String(v);
      sp.addEventListener('click', () => {
        range.value = String(v);
        range.dispatchEvent(new Event('change'));
      });
      ticks.appendChild(sp);
    });
  }
  range.addEventListener('input', () => {
    const wrap = $('#cc-slider');
    if (wrap) wrap.classList.add('dragging');
    updateConcurrencySlider(Number(range.value));
  });
  range.addEventListener('change', () => {
    const wrap = $('#cc-slider');
    if (wrap) wrap.classList.remove('dragging');
  });
  updateConcurrencySlider(Number(range.value) || 3);
}
initConcurrencySlider();

$('#session-search').addEventListener('input', (e) => {
  state.sessionFilter = e.target.value;
  $('.session-search')?.classList.toggle('has-query', !!e.target.value.trim());
  renderSessionList();
});
// 收起侧栏/平板窄轨态下点击搜索图标：展开侧栏（或抽屉）再聚焦输入框
$('.session-search').addEventListener('click', (e) => {
  const app = $('#app');
  if (isTabletWidth() && !app.classList.contains('sidebar-open')) {
    e.preventDefault();
    app.classList.remove('sidebar-collapsed');
    app.classList.add('sidebar-open');
    setTimeout(() => $('#session-search').focus(), 80);
    return;
  }
  if (app.classList.contains('sidebar-collapsed')) {
    e.preventDefault();
    app.classList.remove('sidebar-collapsed');
    // 等展开过渡（max-width .18s）后再聚焦，避免聚焦到仍不可见的输入框
    setTimeout(() => $('#session-search').focus(), 80);
  }
});
$('#btn-sidebar-toggle').addEventListener('click', () => {
  toggleSidebar();
});
$('#btn-mobile-sidebar').addEventListener('click', () => $('#app').classList.toggle('sidebar-open'));
$('#sidebar-scrim').addEventListener('click', () => $('#app').classList.remove('sidebar-open'));

$('#set-concurrency').addEventListener('change', (e) => {
  const prev = state.status?.concurrency || 3;
  const val = Math.max(CC_MIN, Math.min(CC_MAX, parseInt(e.target.value) || 3));
  e.target.value = String(val);
  updateConcurrencySlider(val);
  applySettings({ webConcurrency: val }).catch((err) => {
    e.target.value = String(prev);
    updateConcurrencySlider(prev);
    notify(t('err.settings', { msg: err.message }), 'error');
  });
});
/* ---------------- 模型配置（providers 分组：一个端点配置多个模型，设置面板「模型配置」tab） ---------------- */
let cfgProviderSel = null;   // 当前选中分组：null=未选、'name'=provider、'__new__'=新建
let cfgProviderNewName = '';
let cfgProviderApiKey = '';  // 当前编辑 provider 的已保存 apiKey（眼睛按钮 reveal 用）
let mcNewCatalog = null;     // 新建 provider 模式下「获取模型列表」的临时目录（建组前缓存，勾选即建组）
let mcFetching = null;       // 正在获取模型列表的 provider 名（列表内 loading 态）
const mcAutoFetched = new Set(); // 本会话已自动获取过目录的 provider 名（避免每次刷新都重拉）
// 持久化「本会话已自动获取过」标记（localStorage 按 key 存，刷新页面/重开设置不再自动拉）——
// 模型列表自动获取只发生在该 provider 目录从未加载过且本机从未自动拉过；之后需手动点「获取/刷新模型列表」。
const mcAutoFetchedKey = (name) => 'omni.mcAutoFetched_' + name;
const mcAutoTried = (name) => mcAutoFetched.has(name) || (typeof localStorage !== 'undefined' && !!localStorage.getItem(mcAutoFetchedKey(name)));
const mcMarkAutoTried = (name) => { mcAutoFetched.add(name); try { localStorage.setItem(mcAutoFetchedKey(name), '1'); } catch { /* 隐私/无存储环境忽略 */ } };
let mcEditModel = null;      // 模型编辑弹窗当前目标 { provider, model }

// 模型能力表缓存（models.dev 快照 → /api/settings/model-capabilities；name → {found, context, effortOptions}）
const mcCaps = new Map();
let mcRenderSeq = 0;         // 能力表异步补缺的渲染序号守卫（防并发重排交错）

function providerModelsOf(g) { return Array.isArray(g && g.models) ? g.models : []; }

function formatCtx(n) {
  if (!n) return '';
  if (n >= 1000000) return `${n % 1000000 === 0 ? n / 1000000 : (n / 1000000).toFixed(1)}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}k`;
  return String(n);
}

/** 批量查能力表（去重 + 缓存；失败静默缓存负结果，不阻塞渲染） */
async function fillModelCapabilities(names) {
  const missing = [...new Set(names.filter(Boolean))].filter((n) => !mcCaps.has(n));
  await Promise.all(missing.map(async (n) => {
    try {
      const d = await api('/api/settings/model-capabilities?name=' + encodeURIComponent(n));
      mcCaps.set(n, { found: !!d.found, context: d.context || null, effortOptions: Array.isArray(d.effortOptions) ? d.effortOptions : null });
    } catch {
      mcCaps.set(n, { found: false, context: null, effortOptions: null });
    }
  }));
}

/** 思考级别选项解析：模型自定义 → 全局 → 能力表 → 目录缓存提示 → 默认五档（保证下拉永不空白） */
function effortOptionsOf(s, group, m, catHint) {
  if (m && Array.isArray(m.reasoningEffortOptions) && m.reasoningEffortOptions.length) return m.reasoningEffortOptions;
  if (Array.isArray(s.reasoningEffortOptions) && s.reasoningEffortOptions.length) return s.reasoningEffortOptions;
  const cap = m ? mcCaps.get(m.name) : null;
  if (cap && Array.isArray(cap.effortOptions) && cap.effortOptions.length) return cap.effortOptions;
  if (Array.isArray(catHint) && catHint.length) return catHint;
  return ['low', 'medium', 'high', 'xhigh', 'max'];
}

/** 当前生效思考级别：模型级 → 全局 → 选项第一档（保证下拉有值回显） */
function currentEffortOf(s, m, opts) {
  if (m && m.reasoningEffort) return m.reasoningEffort;
  if (s.reasoningEffort) return s.reasoningEffort;
  return opts[0] || '';
}

/**
 * 自定义请求头 ↔ 文本域互转（每行「名称: 值」，# 开头为注释）。
 * 值支持 {sessionId} 占位符，这里原样保留——请求发出前由后端解析。
 */
function headersToText(h) {
  return Object.entries(h || {}).map(([k, v]) => `${k}: ${v}`).join('\n');
}
function textToHeaders(text) {
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const i = s.indexOf(':');
    if (i <= 0) continue;
    const k = s.slice(0, i).trim();
    const v = s.slice(i + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

/**
 * 添加模型前解析目标 provider 名（手动添加与「获取模型列表」勾选两种方式共用）。
 * - 新建模式（__new__）：先落盘 provider 配置（baseURL/apiKey/userAgent/headers），返回新分组名；
 * - 已选分组：直接返回分组名；未选（null）返回 null（不可添加）。
 */
async function ensureProviderName() {
  if (cfgProviderSel === '__new__' || cfgProviderNewName) {
    const name = $('#p-name').value.trim();
    if (!name) { notify(t('provider.newName'), 'info'); return null; }
    try {
      await api('/api/settings', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerConfig: {
            provider: name,
            baseURL: $('#p-baseurl').value.trim() || undefined,
            apiKey: $('#p-apikey').value.trim() || undefined,
            userAgent: $('#p-useragent').value.trim() || undefined,
            headers: textToHeaders($('#p-headers').value),
          },
        }),
      });
    } catch (err) {
      notify(t('provider.errSave', { msg: err.message }), 'error');
      return null;
    }
    cfgProviderSel = name;
    cfgProviderNewName = '';
    $('#p-apikey').value = '';
    return name;
  }
  return cfgProviderSel || null;
}

/** 渲染顶部 Provider 选择条（搜索过滤后的 chips + 新建按钮）；点击走 #mc-provider-chips 委托 */
function renderProviderBar(s) {
  const chipsBox = $('#mc-provider-chips');
  if (!chipsBox) return;
  const groups = Array.isArray(s.providers) ? s.providers : [];
  const q = ($('#mc-provider-search').value || '').trim().toLowerCase();
  const filtered = groups.filter((g) => !q || (g.name || '').toLowerCase().includes(q));
  const isNew = cfgProviderSel === '__new__' || cfgProviderNewName;
  chipsBox.innerHTML = filtered.map((g) => {
    const active = cfgProviderSel === g.name && !isNew;
    return `<button class="mc-chip${active ? ' active' : ''}" type="button" data-provider="${esc(g.name)}">
      <span class="mc-chip-name">${esc(g.name)}</span>
      <span class="mc-chip-count">${providerModelsOf(g).length}</span>
      <span class="mc-chip-del" data-del="${esc(g.name)}" title="${esc(t('provider.removeProviderConfirm', { name: g.name }))}">✕</span>
    </button>`;
  }).join('') + (filtered.length === 0 && groups.length > 0 ? `<span class="mc-chip-none">${esc(t('provider.noMatch'))}</span>` : '');
}
// 委托监听：chip 点击切换分组 / ✕ 删除 provider（不用 per-item 闭包——每次重建 DOM，
// 闭包捕获的旧 s 可能过期；委托读 state.status 恒为最新）
$('#mc-provider-chips')?.addEventListener('click', async (e) => {
  const del = e.target.closest('.mc-chip-del');
  if (del) {
    const name = del.dataset.del;
    if (!(await uiConfirm(t('provider.removeProviderConfirm', { name })))) return;
    api('/api/settings', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerRemove: { provider: name } }),
    }).then(() => {
      if (cfgProviderSel === name) cfgProviderSel = null;
      refreshStatus().catch(() => {});
    }).catch((err) => notify(t('provider.errDelete', { msg: err.message }), 'error'));
    return;
  }
  const chip = e.target.closest('.mc-chip');
  if (!chip) return;
  cfgProviderSel = chip.dataset.provider ?? '';
  cfgProviderNewName = '';
  closeMcModelEdit(); // 切换分组：关闭可能打开的编辑弹窗
  const s = state.status || {};
  renderProviderBar(s);
  renderProviderPanel(s);
});

/** 渲染 Provider 配置面板（provider 级字段 + 组内模型表格） */
function renderProviderPanel(s) {
  const groups = Array.isArray(s.providers) ? s.providers : [];
  const empty = $('#mc-empty');
  const panel = $('#mc-provider-panel');
  const isNew = cfgProviderSel === '__new__' || cfgProviderNewName;
  const group = !isNew ? groups.find((g) => g.name === cfgProviderSel) || null : null;
  if (!group && !isNew) {
    if (empty) empty.classList.remove('hidden');
    if (panel) panel.classList.add('hidden');
    return;
  }
  if (empty) empty.classList.add('hidden');
  if (panel) panel.classList.remove('hidden');

  const pnameInput = $('#p-name');
  const pnameStatic = $('#p-name-static');
  if (isNew) {
    pnameInput.classList.remove('hidden');
    pnameStatic.textContent = '';
    pnameInput.value = cfgProviderNewName;
  } else {
    pnameInput.classList.add('hidden');
    pnameStatic.textContent = group.name;
  }
  // provider 头徽标（默认模型 / 有覆盖模型）
  const badges = $('#mc-provider-badges');
  if (badges) {
    badges.innerHTML = '';
    if (group) {
      const models = providerModelsOf(group);
      const mk = (cls, txt) => { const b = el('span', 'mc-badge ' + cls, txt); badges.appendChild(b); };
      if (models.some((m) => m.name === s.model || `${group.name}/${m.name}` === s.model)) mk('def', t('provider.defaultBadge'));
      if (models.some((m) => m.overrideBaseURL || m.overrideApiKey)) mk('ovr', t('provider.override'));
    }
  }

  $('#p-baseurl').value = group ? (group.baseURL || '') : '';
  cfgProviderApiKey = group ? (group.apiKey || '') : '';
  const apiKeyInput = $('#p-apikey');
  if (apiKeyInput) {
    // 预填已保存密钥（type=password 掩码显示）；新建 provider 无密钥则留空
    apiKeyInput.type = 'password';
    apiKeyInput.value = cfgProviderApiKey;
    const eyeBtn = $('#btn-p-key-eye');
    if (eyeBtn) {
      const setEyeIcon = (revealed) => eyeBtn.querySelector('use')?.setAttribute('href', revealed ? '#i-eye-off' : '#i-eye');
      setEyeIcon(false);
      eyeBtn.onclick = () => {
        if (!apiKeyInput.value) return; // 无内容可显示
        const revealed = apiKeyInput.type === 'text';
        apiKeyInput.type = revealed ? 'password' : 'text';
        setEyeIcon(!revealed);
      };
    }
  }
  $('#p-useragent').value = group ? (group.userAgent || '') : '';
  const headersInput = $('#p-headers');
  if (headersInput) headersInput.value = headersToText(group ? group.headers : null);
  const fetchResult = $('#p-fetch-result');
  if (fetchResult) fetchResult.classList.add('hidden');
  const saveNote = $('#mc-save-note');
  if (saveNote) saveNote.textContent = '';

  // 删除 provider（新建模式隐藏）
  const delBtn = $('#btn-del-provider');
  if (delBtn) {
    delBtn.classList.toggle('hidden', !!isNew);
    delBtn.onclick = async () => {
      if (!group || !(await uiConfirm(t('provider.removeProviderConfirm', { name: group.name })))) return;
      await withBusy(delBtn, () => api('/api/settings', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerRemove: { provider: group.name } }),
      }).then(() => { cfgProviderSel = null; refreshStatus().catch(() => {}); })
        .catch((err) => notify(t('provider.errDelete', { msg: err.message }), 'error')));
    };
  }
  // 保存 provider（新建 = 创建 + 切到新分组；已有 = 更新）——成功内联提示
  const saveBtn = $('#btn-save-provider');
  if (saveBtn) {
    saveBtn.onclick = () => withBusy(saveBtn, () => {
      const name = isNew ? (pnameInput.value.trim() || '') : group.name;
      if (isNew && !name) { notify(t('provider.newName'), 'info'); return; }
      return api('/api/settings', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerConfig: {
            provider: name,
            baseURL: $('#p-baseurl').value.trim() || undefined,
            apiKey: $('#p-apikey').value.trim() || undefined,
            userAgent: $('#p-useragent').value.trim() || undefined,
            headers: textToHeaders($('#p-headers').value),
          },
        }),
      }).then(() => {
        $('#p-apikey').value = '';
        cfgProviderSel = name;
        cfgProviderNewName = '';
        if (saveNote) {
          saveNote.textContent = t('provider.saved');
          setTimeout(() => { if (saveNote.textContent === t('provider.saved')) saveNote.textContent = ''; }, 2200);
        }
        notify(t('notify.saved'), 'success');
        refreshStatus().catch(() => {});
      }).catch((err) => notify(t('provider.errSave', { msg: err.message }), 'error'));
    });
  }
  // 获取模型列表 / 刷新缓存（GET {baseURL}/models）：
  //  · provider 已保存 → 目录落盘缓存（providers.<name>.modelCatalog），刷新模型列表合并展示
  //  · provider 未保存（新建流程）→ 临时目录 mcNewCatalog，勾选行时先建 provider 再添加
  const fetchBtn = $('#btn-p-fetch');
  if (fetchBtn) {
    const hasCatalog = Array.isArray(group?.modelCatalog) && group.modelCatalog.length > 0;
    fetchBtn.textContent = hasCatalog ? t('provider.refresh') : t('provider.fetch');
    fetchBtn.onclick = () => withBusy(fetchBtn, async () => {
      const b = $('#p-baseurl').value.trim() || (group ? group.baseURL : '');
      if (!b) { notify(t('provider.noBaseURL'), 'error'); return; }
      if (isNew) {
        await doFetchNewCatalog();
      } else {
        mcMarkAutoTried(group.name); // 手动刷新后不再自动拉取
        await doFetchModels(group);
      }
    });
  }
  // 组内模型区（预览列表）：目录 + 已配置合并，勾选即启用、行点击弹窗编辑
  const models = group ? providerModelsOf(group) : [];
  // 先立即同步渲染列表，保证目录与已配置模型立即可见
  renderModelList(s, group, isNew);
  // 能力表补缺后异步刷新列表（补充 context / 思考级别档位提示）
  const seq = ++mcRenderSeq;
  const modelNames = isNew ? [] : models.map((m) => m.name);
  fillModelCapabilities(modelNames).then(() => {
    if (seq !== mcRenderSeq) return;
    const groups2 = Array.isArray(s.providers) ? s.providers : [];
    const live2 = !group ? null : (groups2.find((g) => g.name === group.name) || group);
    renderModelList(s, live2, isNew);
  }).catch(() => {});
  // 模型列表默认获取：已保存 provider 且从未拉取过目录 → 自动拉取（loading 态在列表内展示）
  if (group && !isNew && !Array.isArray(group.modelCatalog) && !mcAutoTried(group.name)) {
    mcMarkAutoTried(group.name);
    doFetchModels(group);
  }
}

/** 拉取已保存 provider 的模型目录（providerDiscover → 服务端落盘缓存），完成后刷新列表 */
async function doFetchModels(group) {
  mcFetching = group.name;
  ++mcRenderSeq; // 使挂起的能力表渲染失效（避免旧 group 引用覆盖新目录）
  const s0 = state.status || {};
  renderModelList(s0, group, false); // 立即显示 loading 行
  const items = await fetchProviderModels(group, true);
  mcFetching = null;
  const s = state.status || {};
  const groups = Array.isArray(s.providers) ? s.providers : [];
  const live = groups.find((g) => g.name === group.name) || group;
  if (items === null) {
    // 失败：列表内联提示（不阻塞已配置模型展示），可点「刷新」重试
    const note = $('#mc-fetch-note');
    if (note) { note.textContent = t('provider.autoFetchFail'); note.classList.remove('hidden'); }
    renderModelList(s, live, false);
    return;
  }
  if (live) live.modelCatalog = items; // 内存即时更新（服务端已落盘，refreshStatus 后同样生效）
  const note = $('#mc-fetch-note');
  if (note) note.classList.add('hidden');
  renderModelList(s, live, false);
}

/** 新建 provider 模式：拉取临时目录（mcNewCatalog），勾选行时先建 provider 再添加 */
async function doFetchNewCatalog() {
  mcFetching = '__new__';
  const s = state.status || {};
  renderModelList(s, null, true);
  const items = await fetchProviderModels(null, false);
  mcFetching = null;
  if (items !== null) mcNewCatalog = items;
  renderModelList(state.status || {}, null, true);
}

/** 调用 providerDiscover（共用获取逻辑）；返回模型条目数组，失败返回 null（错误已内联展示） */
async function fetchProviderModels(group, silent) {
  const b = $('#p-baseurl').value.trim() || (group ? group.baseURL : '');
  if (!b) { if (!silent) notify(t('provider.noBaseURL'), 'error'); return null; }
  const fetchResult = $('#p-fetch-result');
  // “获取中”不在上方状态盒显示——只由模型列表内联 loading 行呈现（空列表 bare 行 / 有内容追加行）；
  // 上方盒子只保留失败/空结果两种终态展示。
  try {
    const data = await api('/api/settings', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerDiscover: {
          baseURL: b,
          apiKey: $('#p-apikey').value.trim() || (group ? group.apiKey : undefined) || undefined,
          userAgent: $('#p-useragent').value.trim() || undefined,
          headers: textToHeaders($('#p-headers').value),
          provider: group ? group.name : undefined, // 已保存 provider → 目录落盘缓存
        },
      }),
    });
    const items = Array.isArray(data.models) ? data.models : [];
    if (fetchResult) fetchResult.classList.add('hidden');
    if (items.length === 0 && !silent) {
      if (fetchResult) { fetchResult.classList.remove('hidden'); fetchResult.innerHTML = `<div>${t('provider.fetchEmpty')}</div>`; }
    }
    return items;
  } catch (err) {
    if (fetchResult) { fetchResult.classList.remove('hidden'); fetchResult.innerHTML = `<div>${t('provider.errFetch', { msg: esc(err.message) })}</div>`; }
    return null;
  }
}

/**
 * 渲染组内模型预览列表（勾选启用 + 点击行弹窗编辑）。
 * **统一模型列表** = 缓存目录（modelCatalog）+ 已配置模型（models）+ 当前选中模型 + 自定义模型。
 * 勾选 = 启用/停用（勾选态始终反映已配置模型，refreshStatus 后保持）；行点击打开编辑弹窗。
 * group 参数只用于定位（内部按 name 从 s.providers 重新读取，避免调用方传入旧引用）。
 */
function renderModelList(s, group, isNew) {
  const box = $('#provider-models');
  if (!box) return;
  const groups = Array.isArray(s.providers) ? s.providers : [];
  const liveGroup = !group ? null : (groups.find((g) => g.name === group.name) || group);
  const models = isNew || !liveGroup ? [] : providerModelsOf(liveGroup);
  const catalog = isNew ? (mcNewCatalog || []) : (liveGroup && Array.isArray(liveGroup.modelCatalog) ? liveGroup.modelCatalog : []);
  // 计数 = 已配置 + 目录未启用（随列表渲染同步，自动获取后即时更新）
  const countEl = $('#p-models-count');
  if (countEl) {
    const configured = models.length;
    const pending = catalog.filter((c) => c && c.id && !models.some((m) => m.name === c.id)).length;
    countEl.textContent = pending > 0 ? `${t('provider.modelsCount', { n: configured })} · ${t('provider.catalogCount', { n: pending })}` : t('provider.modelsCount', { n: configured });
  }
  // 合并：catalog 条目 → 目录态（未勾选）；models 条目 → 已配置态（勾选，catalog 命中补充能力元数据）
  const merged = [];
  const seen = new Set();
  for (const m of models) {
    const cat = catalog.find((c) => c && c.id === m.name);
    merged.push({ ...m, name: m.name, _fromCatalog: false, _ctxHint: cat && cat.context ? cat.context : null });
    seen.add(m.name);
  }
  for (const c of catalog) {
    if (!c || !c.id || seen.has(c.id)) continue;
    merged.push({ name: c.id, _fromCatalog: true, _ctxHint: c.context || null, _effortHint: Array.isArray(c.effortOptions) ? c.effortOptions : null });
  }
  // 当前选中（默认）模型归属本组但不在列表 → 附加（已配置态）
  const cur = s.model || '';
  if (liveGroup && cur && (cur === liveGroup.name || `${liveGroup.name}/${cur}`.includes('/'))) {
    const curName = cur.startsWith(`${liveGroup.name}/`) ? cur.slice(liveGroup.name.length + 1) : cur;
    if (curName && !seen.has(curName) && !isNew) {
      merged.push({ name: curName, _fromCatalog: false, _selected: true, _ctxHint: null });
      seen.add(curName);
    }
  }
  const q = ($('#mc-model-search').value || '').trim().toLowerCase();
  const filtered = merged.filter((m) => !q || m.name.toLowerCase().includes(q) || (m.apiModel || '').toLowerCase().includes(q));
  box.innerHTML = '';
  const fetching = mcFetching === (liveGroup ? liveGroup.name : '__new__');
  // 加载中且列表完全为空：bare 模式（去掉灰底/表头/「空」提示），只显示简洁 loading 行
  if (fetching && merged.length === 0) {
    box.classList.add('bare');
    const load = el('div', 'mc-loading');
    load.appendChild(el('span', 'spin'));
    load.appendChild(el('span', null, t('provider.fetching')));
    box.appendChild(load);
    return;
  }
  box.classList.remove('bare');
  // 表头（吸顶）：勾选 | 模型名 | apiModel | 思考级别 | context | 默认
  const thead = el('div', 'mc-thead');
  const th = (txt, cls) => { const c = el('span', 'mc-th' + (cls ? ' ' + cls : ''), txt); thead.appendChild(c); };
  thead.appendChild(el('span', 'mc-th'));
  th(t('provider.colName'));
  th(t('provider.colApiModel'));
  th(t('provider.colEffort'));
  th(t('provider.colContext'));
  th(t('provider.colDefault'));
  box.appendChild(thead);
  if (filtered.length === 0) {
    box.appendChild(el('div', 'mc-empty-models', merged.length === 0 ? t('provider.emptyModels') : t('provider.noMatch')));
  } else {
    filtered.forEach((m) => box.appendChild(modelListRow(s, liveGroup, m, isNew)));
  }
  if (fetching) {
    const load = el('div', 'mc-loading');
    load.appendChild(el('span', 'spin'));
    load.appendChild(el('span', null, t('provider.fetching')));
    box.appendChild(load);
  }
}

/** 列表行：勾选 = 启用/停用；行点击 = 弹窗编辑（列表仅预览，无行内编辑） */
function modelListRow(s, group, m, isNew) {
  const configured = !m._fromCatalog;
  const isDefault = m.name === s.model || (group && `${group.name}/${m.name}` === s.model) || !!m._selected;
  const cap = mcCaps.get(m.name) || null;
  const effHint = m._effortHint || (cap && Array.isArray(cap.effortOptions) ? cap.effortOptions : null);
  const ctxHint = m._ctxHint || (cap && cap.context ? cap.context : null);
  const row = el('div', 'mc-tr mc-list-tr' + (configured ? '' : ' cat'));
  row.dataset.model = m.name;
  row.title = t('provider.editHint');
  // 勾选列：已配置始终勾选（refreshStatus 后回显真实状态）
  const chkCell = el('div', 'mc-cell mc-cell-chk');
  const chk = el('input', 'mc-check');
  chk.type = 'checkbox';
  chk.checked = configured;
  chk.title = configured ? t('provider.disableHint') : t('provider.enableHint');
  chk.addEventListener('change', () => toggleModelEnable(s, group, m, chk.checked, isNew));
  chkCell.appendChild(chk);
  row.appendChild(chkCell);
  // 模型名 + 状态徽标（默认 / 目录）
  const nameCell = el('div', 'mc-cell mc-model-name');
  nameCell.appendChild(el('span', 'mc-name', m.name));
  if (isDefault) nameCell.appendChild(el('span', 'mc-badge def', t('provider.defaultBadge')));
  if (m._fromCatalog) nameCell.appendChild(el('span', 'mc-badge cat', t('provider.catalogBadge')));
  row.appendChild(nameCell);
  // apiModel 预览
  const apiCell = el('div', 'mc-cell mc-prev');
  apiCell.appendChild(el('span', 'mc-prev-text', m.apiModel || m.name));
  row.appendChild(apiCell);
  // 思考级别预览（目录/能力表档位提示）
  const effCell = el('div', 'mc-cell mc-prev');
  effCell.appendChild(el('span', 'mc-prev-text', effHint && effHint.length ? effHint.join('/') : '—'));
  row.appendChild(effCell);
  // context 预览（目录/能力表提示）
  const ctxCell = el('div', 'mc-cell mc-prev');
  const ctxVal = (m.limit && m.limit.context) || ctxHint || '';
  ctxCell.appendChild(el('span', 'mc-prev-text' + (ctxVal ? '' : ' muted'), ctxVal ? formatCtx(ctxVal) : '—'));
  row.appendChild(ctxCell);
  // 默认（★）快捷动作
  const defCell = el('div', 'mc-cell mc-cell-center');
  if (configured) {
    const defBtn = el('button', 'mc-def-btn' + (isDefault ? ' on' : ''), isDefault ? '★' : '☆');
    defBtn.type = 'button';
    defBtn.title = isDefault ? t('provider.defaultSet') : t('provider.setDefault');
    if (!isDefault) {
      defBtn.addEventListener('click', () => {
        api('/api/settings', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ setDefaultModel: { model: `${group.name}/${m.name}` } }),
        }).then(() => refreshStatus().catch(() => {}))
          .catch((err) => notify(t('provider.errSetDefault', { msg: err.message }), 'error'));
      });
    }
    defCell.appendChild(defBtn);
  } else {
    defCell.appendChild(el('span', 'mc-cat-dash', '—'));
  }
  row.appendChild(defCell);
  // 点击行（非勾选/按钮区域）→ 打开编辑弹窗
  row.addEventListener('click', (e) => {
    if (e.target.closest('input, button')) return;
    openMcModelEdit(s, group, m, isNew);
  });
  return row;
}

/** 勾选切换：启用 = 添加（能力表/目录自动预填默认值）；停用 = 移除模型 */
async function toggleModelEnable(s, group, m, on, isNew) {
  let provider = group ? group.name : null;
  if (!provider) {
    provider = await ensureProviderName(); // 新建模式：先落盘 provider 再添加
    if (!provider) return;
  }
  if (on) {
    await fillModelCapabilities([m.name]);
    const cap = mcCaps.get(m.name) || null;
    try {
      await api('/api/settings', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerModel: {
            provider,
            modelName: m.name,
            contextLimit: m._ctxHint || (cap && cap.context ? cap.context : undefined),
            reasoningEffortOptions: m._effortHint && m._effortHint.length > 1 ? m._effortHint : (cap && Array.isArray(cap.effortOptions) && cap.effortOptions.length > 1 ? cap.effortOptions : undefined),
          },
        }),
      });
    } catch (err) {
      notify(t('provider.errAdd', { msg: err.message }), 'error');
    }
  } else {
    if (!(await uiConfirm(t('provider.removeConfirm', { name: m.name })))) return;
    try {
      await api('/api/settings', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ providerRemove: { provider, modelName: m.name } }),
      });
      if (mcEditModel && mcEditModel.provider === provider && mcEditModel.model.name === m.name) closeMcModelEdit();
    } catch (err) {
      notify(t('provider.errDelete', { msg: err.message }), 'error');
    }
  }
  refreshStatus().catch(() => {}); // 勾选态始终回显真实状态
}

/** 打开模型编辑弹窗（列表行点击；新建模式下先落盘 provider 再打开） */
function openMcModelEdit(s, group, m, isNew) {
  const doOpen = (provider, g) => {
    mcEditModel = { provider, model: m };
    renderMcModelEdit(state.status || {}, g, m);
    $('#mc-model-edit').classList.remove('hidden');
    const first = $('#mc-edit-body input, #mc-edit-body select');
    if (first) first.focus();
  };
  if (isNew || !group) {
    ensureProviderName().then((provider) => {
      if (!provider) return;
      const s2 = state.status || {};
      const groups = Array.isArray(s2.providers) ? s2.providers : [];
      const g = groups.find((x) => x.name === provider) || null;
      doOpen(provider, g);
    });
    return;
  }
  doOpen(group.name, group);
}

/** 渲染编辑弹窗表单：上下文/思考级别等默认值取自目录/能力表（models.dev），列表仅预览 */
function renderMcModelEdit(s, group, m) {
  const body = $('#mc-edit-body');
  if (!body) return;
  body.innerHTML = '';
  const cap = mcCaps.get(m.name) || null;
  const opts = effortOptionsOf(s, group, m, m._effortHint);
  const curEff = currentEffortOf(s, m, opts);
  const ctxHint = m._ctxHint || (cap && cap.context ? cap.context : null);
  const hasOverride = !!(m.overrideBaseURL || m.overrideApiKey);
  // 模型名（静态）
  const nameRow = el('div', 'pm-row mc-edit-row');
  nameRow.appendChild(el('label', null, t('provider.colName')));
  nameRow.appendChild(el('span', 'mc-edit-name', m.name));
  body.appendChild(nameRow);
  // apiModel（API 名）
  const apiIn = el('input', 'cfg-text mc-e-api');
  apiIn.value = m.apiModel || '';
  apiIn.placeholder = m.name;
  const apiRow = el('div', 'pm-row mc-edit-row');
  apiRow.appendChild(el('label', null, t('provider.fldApiModel')));
  apiRow.appendChild(apiIn);
  body.appendChild(apiRow);
  // 显示名
  const dispIn = el('input', 'cfg-text mc-e-display');
  dispIn.value = m.displayName || '';
  dispIn.placeholder = m.name;
  const dispRow = el('div', 'pm-row mc-edit-row');
  dispRow.appendChild(el('label', null, t('provider.fldDisplay')));
  dispRow.appendChild(dispIn);
  body.appendChild(dispRow);
  // 上下文长度（默认取目录/能力表）
  const ctxIn = el('input', 'cfg-text mc-e-ctx');
  ctxIn.type = 'number'; ctxIn.min = '0'; ctxIn.step = '1000';
  ctxIn.value = (m.limit && m.limit.context) || '';
  ctxIn.placeholder = ctxHint ? formatCtx(ctxHint) : '128000';
  const ctxBox = el('div', 'pm-ctx-input');
  ctxBox.appendChild(ctxIn);
  const ctxPresets = el('div', 'pm-ctx-presets');
  [['128K', 128000], ['200K', 200000], ['1M', 1000000], ['2M', 2000000]].forEach(([lbl, val]) => {
    const btn = el('button', 'ctx-preset-btn', lbl);
    btn.type = 'button';
    btn.onclick = () => { ctxIn.value = val; };
    ctxPresets.appendChild(btn);
  });
  ctxBox.appendChild(ctxPresets);
  const ctxRow = el('div', 'pm-row mc-edit-row');
  ctxRow.appendChild(el('label', null, t('provider.fldContext')));
  ctxRow.appendChild(ctxBox);
  body.appendChild(ctxRow);
  // 思考级别选项（默认取目录/能力表）
  const effIn = el('input', 'cfg-text mc-e-efforts');
  effIn.value = (m.reasoningEffortOptions || []).join(', ');
  effIn.placeholder = (cap && cap.effortOptions) ? cap.effortOptions.join(', ') : 'low, medium, high, xhigh, max';
  const effBox = el('div', 'pm-eff-input');
  effBox.appendChild(effIn);
  if (cap && cap.found) effBox.appendChild(el('p', 'pm-hint mc-caps-src', `· ${t('provider.fromModelsDev')}`));
  else effBox.appendChild(el('p', 'pm-hint', t('settings.variantsDesc')));
  const effRow = el('div', 'pm-row mc-edit-row');
  effRow.appendChild(el('label', null, t('provider.fldEfforts')));
  effRow.appendChild(effBox);
  body.appendChild(effRow);
  // 当前思考级别（Think Level）
  const allEfforts = Array.from(new Set([...opts, 'none', 'auto', 'low', 'medium', 'high', 'xhigh', 'max']));
  const curSel = el('select', 'setting-control mc-e-effort');
  allEfforts.forEach((o) => {
    const op = document.createElement('option');
    op.value = o; op.textContent = o;
    if (o === curEff) op.selected = true;
    curSel.appendChild(op);
  });
  if (!curEff || !allEfforts.includes(curEff)) curSel.selectedIndex = 0;
  const curRow = el('div', 'pm-row mc-edit-row');
  curRow.appendChild(el('label', null, t('provider.fldEffort')));
  curRow.appendChild(curSel);
  body.appendChild(curRow);
  // 继承 / 覆盖（模型级自定义端点）
  const ovrRow = el('div', 'pm-row mc-edit-row');
  ovrRow.appendChild(el('label', null, ''));
  const inheritTog = el('span', 'inherit-toggle' + (hasOverride ? '' : ' active'), t('provider.inherit'));
  inheritTog.dataset.mode = 'inherit';
  const overrideTog = el('span', 'inherit-toggle' + (hasOverride ? ' active' : ''), t('provider.override'));
  overrideTog.dataset.mode = 'override';
  ovrRow.appendChild(inheritTog);
  ovrRow.appendChild(el('span', null, '/'));
  ovrRow.appendChild(overrideTog);
  const ovrUrl = el('input', 'cfg-text mc-e-ovr-url');
  ovrUrl.placeholder = group ? (group.baseURL || 'baseURL') : 'baseURL';
  ovrUrl.style.display = hasOverride ? '' : 'none';
  const ovrKey = el('input', 'cfg-text mc-e-ovr-key');
  ovrKey.type = 'password';
  ovrKey.placeholder = 'sk-…';
  ovrKey.style.display = hasOverride ? '' : 'none';
  ovrRow.appendChild(ovrUrl);
  ovrRow.appendChild(ovrKey);
  body.appendChild(ovrRow);
  [inheritTog, overrideTog].forEach((tog) => {
    tog.addEventListener('click', () => {
      inheritTog.classList.toggle('active', tog === inheritTog);
      overrideTog.classList.toggle('active', tog === overrideTog);
      const isOvr = tog === overrideTog;
      ovrUrl.style.display = isOvr ? '' : 'none';
      ovrKey.style.display = isOvr ? '' : 'none';
    });
  });
  // 保存 / 取消
  const actRow = el('div', 'pm-row mc-edit-actions');
  const saveNote = el('span', 'save-note');
  const cancelBtn = el('button', 'secondary-button', t('modal.cancel'));
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', closeMcModelEdit);
  const saveBtn = el('button', 'primary-button', t('provider.save'));
  saveBtn.type = 'button';
  saveBtn.addEventListener('click', () => {
    const isOverride = overrideTog.classList.contains('active');
    api('/api/settings', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerModel: {
          provider: mcEditModel.provider,
          modelName: m.name,
          apiModel: apiIn.value.trim() || undefined,
          displayName: dispIn.value.trim() || undefined,
          reasoningEffortOptions: effIn.value.split(',').map((x) => x.trim()).filter(Boolean) || undefined,
          reasoningEffort: curSel.value || undefined,
          contextLimit: Number(ctxIn.value) > 0 ? Number(ctxIn.value) : undefined,
          overrideBaseURL: isOverride ? (ovrUrl.value.trim() || undefined) : undefined,
          overrideApiKey: isOverride ? (ovrKey.value.trim() || undefined) : undefined,
        },
      }),
    }).then(() => {
      saveNote.textContent = t('provider.saved');
      setTimeout(() => {
        closeMcModelEdit();
        refreshStatus().catch(() => {});
      }, 350);
    }).catch((err) => notify(t('provider.errSave', { msg: err.message }), 'error'));
  });
  actRow.appendChild(saveNote);
  actRow.appendChild(cancelBtn);
  actRow.appendChild(saveBtn);
  body.appendChild(actRow);
}

function closeMcModelEdit() {
  $('#mc-model-edit').classList.add('hidden');
  mcEditModel = null;
}
// 弹窗关闭：✕ / 点击遮罩 / Esc（Esc 链在全局 keydown 中优先处理）
$('#btn-close-mc-edit')?.addEventListener('click', closeMcModelEdit);
$('#mc-model-edit')?.addEventListener('click', (e) => { if (e.target === e.currentTarget) closeMcModelEdit(); });

/** 设置面板「模型配置」tab 数据刷新：Provider 条 + 面板 + 模型表格 */
function fillModelConfigForm(s) {
  // 首次打开（从未选择过分组）：自动选中当前默认模型所属的 provider 分组——
  // 已添加的 provider 模型列表直接可见（而非停在空态）
  if (cfgProviderSel === null) {
    const groups = Array.isArray(s.providers) ? s.providers : [];
    if (groups.length > 0) {
      const cur = s.model || '';
      const named = groups.find((g) => g.name);
      const own = groups.find((g) => g.name && providerModelsOf(g).some((m) => m.name === cur || `${g.name}/${m.name}` === cur));
      cfgProviderSel = own ? own.name : (named ? named.name : groups[0].name);
    }
  }
  renderProviderBar(s);
  renderProviderPanel(s);
  // 添加模型（组内；新建模式下先落盘 provider 配置再添加）——onclick 覆盖注册防重复监听。
  // 能力表命中的自动预填 context / 思考级别选项；添加后自动展开新行编辑其余字段。
  const nameInput = $('#pm-name');
  if (nameInput) {
    nameInput.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        $('#btn-add-model')?.click();
      }
    };
  }
  $('#btn-add-model').onclick = async () => {
    const modelName = nameInput.value.trim();
    if (!modelName) return;
    const provider = await ensureProviderName();
    if (!provider) return;
    await fillModelCapabilities([modelName]);
    const cap = mcCaps.get(modelName) || null;
    api('/api/settings', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerModel: {
          provider,
          modelName,
          contextLimit: cap && cap.context ? cap.context : undefined,
          reasoningEffortOptions: cap && Array.isArray(cap.effortOptions) && cap.effortOptions.length > 1 ? cap.effortOptions : undefined,
        },
      }),
    }).then(async () => {
      nameInput.value = '';
      await refreshStatus();
      // 添加后直接打开编辑弹窗（填写 apiModel/上下文/思考级别等）
      const s2 = state.status || {};
      const groups = Array.isArray(s2.providers) ? s2.providers : [];
      const g = groups.find((x) => x.name === provider) || null;
      const mm = g ? providerModelsOf(g).find((x) => x.name === modelName) : null;
      if (mm) openMcModelEdit(s2, g, mm, false);
      else { cfgProviderSel = provider; renderProviderBar(s2); renderProviderPanel(s2); }
    }).catch((err) => notify(t('provider.errAdd', { msg: err.message }), 'error'));
  };
  // 新建 provider
  $('#btn-provider-new').onclick = () => {
    cfgProviderSel = '__new__';
    cfgProviderNewName = '';
    mcNewCatalog = null;
    closeMcModelEdit();
    renderProviderBar(s);
    renderProviderPanel(s);
  };
}
// Provider / 模型搜索过滤（实时）
$('#mc-provider-search')?.addEventListener('input', () => {
  const s = state.status || {};
  renderProviderBar(s);
});
$('#mc-model-search')?.addEventListener('input', () => {
  const s = state.status || {};
  const groups = Array.isArray(s.providers) ? s.providers : [];
  const isNew = cfgProviderSel === '__new__' || cfgProviderNewName;
  const group = !isNew ? groups.find((g) => g.name === cfgProviderSel) || null : null;
  renderModelList(s, group, isNew);
});
$('#plan-mode').addEventListener('change', (e) => {
  applySettings({ planMode: e.target.checked }).catch((err) => notify(t('err.settings', { msg: err.message }), 'error'));
});

/* ---------------- 文件夹浏览器（页面内，服务端列目录） ---------------- */
let dirPickerPath = null;

function openDirPicker(startPath) {
  dirPickerPath = startPath;
  $('#dirpicker-modal').classList.remove('hidden');
  navigateDirPicker(startPath);
}

function closeDirPicker() {
  $('#dirpicker-modal').classList.add('hidden');
}

async function navigateDirPicker(p) {
  const list = $('#dirpicker-list');
  list.innerHTML = '';
  list.appendChild(el('div', 'dir-empty', t('dir.loading')));
  try {
    const data = await api(`/api/fs/dirs?path=${encodeURIComponent(p)}`);
    dirPickerPath = data.current;
    $('#dirpicker-current').textContent = data.current;
    list.innerHTML = '';
    if (!data.dirs.length) {
      list.appendChild(el('div', 'dir-empty', t('dir.empty')));
      return;
    }
    for (const name of data.dirs) {
      const item = el('button', 'dir-item');
      item.type = 'button';
      item.appendChild(el('span', 'dir-name', name));
      item.addEventListener('click', () => navigateDirPicker(`${data.current}/${name}`.replace(/\/+/g, '/')));
      list.appendChild(item);
    }
  } catch (e) {
    list.innerHTML = '';
    list.appendChild(el('div', 'dir-empty', t('dir.unreadable', { msg: e.message })));
  }
}

$('#btn-dir-up').addEventListener('click', () => {
  if (dirPickerPath && dirPickerPath !== '/') navigateDirPicker(dirPickerPath.replace(/\/[^/]+\/?$/, '') || '/');
});
$('#btn-dir-select').addEventListener('click', () => {
  if (!dirPickerPath) return;
  closeDirPicker();
  switchWorkspace(dirPickerPath).catch((err) => notify(t('err.workspaceSwitch', { msg: err.message }), 'error'));
});
$('#btn-dir-cancel').addEventListener('click', closeDirPicker);
$('#btn-close-dirpicker').addEventListener('click', closeDirPicker);
$('#dirpicker-modal').addEventListener('click', (e) => {
  if (e.target === $('#dirpicker-modal')) closeDirPicker();
});

/* 会话消息区点击空白时聚焦输入 */
$('#messages').addEventListener('click', (e) => {
  if (e.target === $('#messages')) input.focus();
});

/* 断线/窗口重建后恢复服务端持有的交互与当前流；重复事件按 ID 去重。 */
async function restorePending(snapshot) {
  const snap = snapshot || await api('/api/pending');
  const active = new Set();
  for (const item of snap.approvals || []) { active.add(`${item.sessionId}:approval:${item.approvalId}`); interactionCard({ ...item, type: 'approval', id: item.approvalId }); }
  for (const item of snap.asks || []) { active.add(`${item.sessionId}:ask:${item.askId}`); interactionCard({ ...item, type: 'ask', id: item.askId }); }
  for (const [key, card] of state.waiters) if (!active.has(key)) removeInteractionCard(card);
}
async function restoreServerSnapshot(reloadHistory) {
  const snap = await api('/api/snapshot');
  lastEventSeq = snap.seq;
  if (snap.status) bus.emit('status', snap.status);
  if (reloadHistory && state.session) await selectSession(state.session, true);
  const live = (snap.active || []).find((a) => a.sessionId === state.session);
  if (live) {
    if (live.thinking) { bus.emit('thinking.start', live); bus.emit('thinking.chunk', { ...live, text: live.thinking }); }
    for (const tool of live.tools || []) bus.emit('tool.start', tool);
    if (live.answer) bus.emit('answer.chunk', { ...live, text: live.answer });
  }
  await restorePending(snap);
}

let captureImage = null, captureStart = null, captureSelection = null;
let desktopCaptureBusy = false;

async function importDesktopClipboard(payload) {
  if (desktopCaptureBusy) return;
  desktopCaptureBusy = true;
  $('#btn-clipboard').disabled = true;
  try {
    const item = payload || await desktop.readClipboard();
    if (item.kind === 'image') {
      // 复用文件压缩与图片能力检查，保留图片而不是退化成无实际路径的占位符。
      const response = await window.fetch(item.dataUrl);
      await handleAttachFiles([new File([await response.blob()], item.name, { type: 'image/png' })]);
    } else if (item.kind === 'text' && typeof item.content === 'string') {
      state.attachments.push({ id: attachId(), kind: 'text', name: item.name, size: item.size, content: item.content });
      renderAttachList(); updateComposer();
      if (item.truncated) notify(state.language === 'en' ? 'Clipboard text truncated to 30K characters.' : '剪贴板文字超过上限，已保留前 30K 字符。', 'info');
    }
    // compact 容量很小，附件出现后展开，保证预览条和输入框都可见。
    if (desktopMode) { applyDesktopCompact(false); await desktop.expandBotWindow?.(); }
    input.focus();
  } catch (error) { notify(error.message, 'error'); }
  finally { desktopCaptureBusy = false; $('#btn-clipboard').disabled = false; }
}

function drawScreenCapture() {
  if (!captureImage) return;
  const canvas = $('#screen-capture-canvas'), ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(captureImage, 0, 0);
  const s = captureSelection;
  const valid = s && s.width >= 6 && s.height >= 6;
  if (valid) {
    ctx.fillStyle = 'rgba(0,0,0,.45)';
    ctx.fillRect(0, 0, canvas.width, s.y);
    ctx.fillRect(0, s.y + s.height, canvas.width, canvas.height - s.y - s.height);
    ctx.fillRect(0, s.y, s.x, s.height);
    ctx.fillRect(s.x + s.width, s.y, canvas.width - s.x - s.width, s.height);
    ctx.strokeStyle = '#5e9bff'; ctx.lineWidth = Math.max(2, canvas.width / canvas.clientWidth * 2);
    ctx.strokeRect(s.x, s.y, s.width, s.height);
  }
  $('#screen-capture-add').textContent = valid ? (state.language === 'en' ? 'Attach selection' : '添加选区') : (state.language === 'en' ? 'Attach screen' : '添加整屏');
}
function closeScreenCapture() {
  $('#screen-capture-modal').classList.add('hidden');
  captureImage = null; captureStart = null; captureSelection = null;
  const canvas = $('#screen-capture-canvas'); canvas.width = 0; canvas.height = 0;
  input.focus();
}
async function openScreenCapture() {
  if (!desktop?.captureScreen || desktopCaptureBusy) return;
  desktopCaptureBusy = true;
  $('#btn-screen-capture').disabled = true;
  try {
    if (desktopMode) { applyDesktopCompact(false); await desktop.expandBotWindow?.(); }
    const shot = await desktop.captureScreen();
    const image = new Image();
    await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error('无法读取截图，请重试。')); image.src = shot.dataUrl; });
    captureImage = image; captureStart = null; captureSelection = null;
    const canvas = $('#screen-capture-canvas');
    canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
    $('#screen-capture-modal').classList.remove('hidden');
    drawScreenCapture();
    $('#screen-capture-add').focus();
  } catch (error) { notify(error.message, 'error'); }
  finally { desktopCaptureBusy = false; $('#btn-screen-capture').disabled = false; }
}
async function attachScreenSelection() {
  const button = $('#screen-capture-add');
  if (!captureImage || button.disabled) return;
  const source = captureImage;
  button.disabled = true;
  try {
  const s = captureSelection && captureSelection.width >= 6 && captureSelection.height >= 6 ? captureSelection : { x: 0, y: 0, width: captureImage.naturalWidth, height: captureImage.naturalHeight };
  const canvas = document.createElement('canvas');
  canvas.width = s.width; canvas.height = s.height;
  canvas.getContext('2d').drawImage(captureImage, s.x, s.y, s.width, s.height, 0, 0, s.width, s.height);
  // JPEG 上限可控；发送前继续复用现有附件压缩流程。
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .92));
  if (captureImage !== source) return; // 转码期间取消/重开截图，不再把旧图加回草稿。
  if (!blob) { notify('无法处理截图，请重新选择。', 'error'); return; }
  closeScreenCapture();
  await handleAttachFiles([new File([blob], '屏幕截图.jpg', { type: 'image/jpeg' })]);
  input.focus();
  } finally { button.disabled = false; }
}
function initCaptureUI() {
  $('#attachment-preview-close').addEventListener('click', closeAttachmentPreview);
  $('#attachment-preview').addEventListener('click', e => { if (e.target === $('#attachment-preview')) closeAttachmentPreview(); });
  $('#screen-capture-close').addEventListener('click', closeScreenCapture);
  $('#screen-capture-cancel').addEventListener('click', closeScreenCapture);
  $('#screen-capture-modal').addEventListener('click', e => { if (e.target === $('#screen-capture-modal')) closeScreenCapture(); });
  $('#screen-capture-add').addEventListener('click', () => void attachScreenSelection());
  $('#screen-capture-reset').addEventListener('click', () => { captureStart = null; captureSelection = null; drawScreenCapture(); });
  const canvas = $('#screen-capture-canvas');
  const point = event => {
    const r = canvas.getBoundingClientRect();
    return { x: Math.round(Math.max(0, Math.min(1, (event.clientX - r.left) / r.width)) * canvas.width), y: Math.round(Math.max(0, Math.min(1, (event.clientY - r.top) / r.height)) * canvas.height) };
  };
  canvas.addEventListener('pointerdown', event => {
    if (!captureImage || event.button !== 0) return;
    event.preventDefault(); canvas.setPointerCapture(event.pointerId);
    captureStart = point(event); captureSelection = null; drawScreenCapture();
  });
  canvas.addEventListener('pointermove', event => {
    if (!captureStart) return;
    const p = point(event);
    captureSelection = { x: Math.min(captureStart.x, p.x), y: Math.min(captureStart.y, p.y), width: Math.abs(p.x - captureStart.x), height: Math.abs(p.y - captureStart.y) };
    drawScreenCapture();
  });
  canvas.addEventListener('pointerup', () => { captureStart = null; });
  canvas.addEventListener('pointercancel', () => { captureStart = null; });
}

function applyDesktopCompact(compact) {
  compact = compact === true && !petChatMode;
  document.body.classList.toggle('omni-bot-compact', desktopMode && compact);
  scheduleComposerPopovers();
  requestAnimationFrame(() => {
    if (state.autoFollow && !compact) scrollBottom(true);
    if (compact) input.focus();
  });
}

function applyDesktopMode(bot, compact = false, petChat = false) {
  desktopMode = bot === true;
  petChatMode = desktopMode && petChat;
  // `?bot=1` 表示这个 renderer 由 --bot 的无边框透明窗口创建；切到完整视图后
  // 仍沿用自定义窗口控件（frame 不能在运行时切换）。
  const customChrome = !!desktop && new URLSearchParams(location.search).get('bot') === '1';
  document.body.classList.toggle('omni-bot', desktopMode);
  document.body.classList.toggle('omni-pet-chat', petChatMode);
  document.body.classList.toggle('omni-desktop-custom', customChrome);
  document.body.classList.toggle('omni-desktop-full', customChrome && !desktopMode);
  applyDesktopCompact(compact);
  requestAnimationFrame(() => { if (state.autoFollow) scrollBottom(true); });
  input.focus();
}
async function openDesktopSettings() {
  if (!desktop?.desktopInfo) return;
  try {
    const info = await desktop.desktopInfo();
    $('#desktop-shortcut').value = info.shortcut || '';
    $('#desktop-clipboard-shortcut').value = info.clipboardShortcut || '';
    $('#desktop-login').checked = info.openAtLogin;
    $('#desktop-login').disabled = !info.loginSupported;
    $('#desktop-notifications').checked = info.notifications;
    const soundEl = $('#desktop-sound');
    if (soundEl) soundEl.checked = info.sound === true;
    $('#desktop-settings-error').textContent = !info.shortcutRegistered || info.clipboardShortcutRegistered === false ? '唤起或剪贴板快捷键注册失败，请更换组合。' : (!info.loginSupported ? '登录自启需要安装打包后的桌面应用。' : '');
    $('#desktop-settings').classList.remove('hidden');
    $('#desktop-shortcut').focus();
  } catch (error) { notify(error.message, 'error'); }
}
function initDesktopBridge() {
  initCaptureUI();
  applyDesktopMode(desktopMode && !!desktop, false, petChatMode);
  if (!desktop?.desktopInfo) return;
  $('#desktop-capture-tools').classList.remove('hidden');
  $('#btn-clipboard').addEventListener('click', () => void importDesktopClipboard());
  $('#btn-screen-capture').addEventListener('click', () => void openScreenCapture());
  $('#bot-open-full')?.addEventListener('click', () => desktop.openFullWindow());
  $('#bot-hide')?.addEventListener('click', () => desktop.hide());
  $('#pet-chat-new')?.addEventListener('click', () => newSession().then(() => input.focus()).catch(error => notify(error.message, 'error')));
  $('#pet-chat-sessions')?.addEventListener('click', openSessionSwitch);
  $('#bot-desktop-settings')?.addEventListener('click', openDesktopSettings);
  $('#bot-expand')?.addEventListener('click', () => {
    applyDesktopCompact(false);
    desktop.expandBotWindow?.();
  });
  $('#bot-new')?.addEventListener('click', () => {
    newSession()
      .then(() => {
        applyDesktopCompact(true);
        desktop.compactBotWindow?.();
        input.focus();
      })
      .catch((error) => notify(error.message, 'error'));
  });
  $('#win-min')?.addEventListener('click', () => desktop.minimizeWindow?.());
  $('#win-max')?.addEventListener('click', () => desktop.toggleMaximizeWindow?.());
  $('#win-close')?.addEventListener('click', () => desktop.closeWindow?.());
  $('#desktop-close')?.addEventListener('click', () => { $('#desktop-settings').classList.add('hidden'); input.focus(); });
  $('#desktop-settings')?.addEventListener('click', (event) => { if (event.target === $('#desktop-settings')) $('#desktop-settings').classList.add('hidden'); });
  $('#desktop-save')?.addEventListener('click', async () => {
    const button = $('#desktop-save'); button.disabled = true;
    try {
      const result = await desktop.setBotSettings({ shortcut: $('#desktop-shortcut').value.trim(), clipboardShortcut: $('#desktop-clipboard-shortcut').value.trim(), openAtLogin: $('#desktop-login').checked, notifications: $('#desktop-notifications').checked, sound: $('#desktop-sound')?.checked === true });
      if (result.error) throw new Error(result.error);
      if (result.shortcutRegistered === false) throw new Error('快捷键已被其它应用占用，请更换组合。');
      if (result.clipboardShortcutRegistered === false) throw new Error('剪贴板快捷键已被其它应用占用，请更换组合。');
      $('#desktop-settings').classList.add('hidden'); input.focus();
    } catch (error) { $('#desktop-settings-error').textContent = error.message; }
    finally { button.disabled = false; }
  });
  desktop.onDesktopAction?.((action) => {
    if (action.type === 'mode') applyDesktopMode(action.bot, action.compact === true, action.petChat === true);
    if (action.type === 'compact') applyDesktopCompact(action.compact === true);
    if (action.type === 'new-session') {
      newSession().then(() => { applyDesktopCompact(true); input.focus(); }).catch((error) => notify(error.message, 'error'));
    }
    if (action.type === 'focus') input.focus();
    if (action.type === 'settings') openSettings();
    if (action.type === 'desktop-settings') openDesktopSettings();
    if (action.type === 'pet-settings') petWidget?.openSettings();
    if (action.type === 'clipboard') void importDesktopClipboard(action.payload);
    if (action.type === 'capture-screen') void openScreenCapture();
    if (action.type === 'choose-workspace') browseWorkspace();
    if (action.type === 'session' && action.sessionId) selectSession(action.sessionId).then(() => input.focus()).catch((error) => notify(error.message, 'error'));
  });
  desktop.desktopInfo().then((info) => applyDesktopMode(info.bot, info.compact === true, info.petChat === true)).catch(() => {});
}

$('#btn-notifications')?.addEventListener('click', () => openNotificationsModal());

/* ---------------- 启动 ---------------- */
(async function init() {
  // 立即应用主题（读 localStorage，避免首帧闪白 / 主题闪烁）+ 加载跨端命名主题目录
  state.themeName = getStoredThemeName() || state.themeName || 'opencode';
  applyTheme(getStoredTheme(), state.themeName);
  loadNotifications();
  loadSystemNotifyPref();
  void syncNotificationsFromServer();
  void loadThemes();
  initComposerPopovers();
  initDesktopBridge();
  const petHost = document.createElement('div'); document.body.append(petHost);
  petWidget = window.OmniPet?.mount(petHost, {
    openSession: selectSession,
    openSettings: () => openSettingsPane('pet'),
    focus: () => input.focus(),
  });
  initScrollFollow();
  try {
    await refreshStatus();
  } catch (e) {
    // 连接失败：左侧栏 top-status-dot 由 SSE onerror 标红，此处静默
  }
  await loadCustomCommandsCatalog();
  try {
    state.sessions = await api('/api/sessions');
    renderSessionList();
    const requestedSession = new URLSearchParams(location.search).get('session');
    const initial = state.sessions.find((s) => s.id === requestedSession) || (!petChatMode && state.sessions.find((s) => !state.status?.cwd || s.project === state.status.cwd));
    if (initial) await selectSession(initial.id, true);
    else renderWelcome();
  } catch (e) { renderWelcome(); }
  await restoreServerSnapshot(false).catch(() => {});
  if (desktop?.takeWorkspaceDraft) {
    try {
      const draft = await desktop.takeWorkspaceDraft();
      if (draft) {
        await newSession();
        input.value = draft.text;
        state.attachments = draft.attachments.map(a => ({ ...a, id: attachId() }));
        renderAttachList(); autoResize(); updateComposer();
        if (desktopMode && state.attachments.length) { applyDesktopCompact(false); await desktop.expandBotWindow?.(); }
      }
    } catch (error) { notify(error.message, 'error'); }
  }
  connectSSE();
  await desktop?.ready?.();
})();

/* 退出时触发 autoMemory（用 sendBeacon 保证页面关闭时仍能发送） */
window.addEventListener('beforeunload', () => {
  if (navigator.sendBeacon) {
    navigator.sendBeacon(workspaceUrl('/api/finalize'), new Blob([JSON.stringify({ sessionId: state.session })], { type: 'application/json' }));
  }
});

/* spinner 动画 */
let _instantStaled = false; // 瞬时速率停滞后已回退（避免每 200ms 重复重绘）
setInterval(() => {
  // 瞬时速率新鲜度：>2.5s 无流式 chunk（思考停顿/长工具间隔）→ 刷新元信息行，回退隐藏旧瞬时值
  if (state.liveStream && Date.now() - _liveStreamAt > 2500) {
    if (!_instantStaled) { _instantStaled = true; updateComposerMeta(); }
  } else if (_instantStaled) {
    _instantStaled = false; // 新 chunk 已到达（stream.progress 会重绘），仅复位标记
  }
  spinIdx++;
  const frame = SPIN[spinIdx % SPIN.length];
  document.querySelectorAll('.tool-card.running .spin, .explored-block.running .spin, .tc-diff.running .spin, .mc-loading .spin, #cmd-panel .cmd-empty .spin').forEach((n) => {
    n.textContent = frame;
  });
}, 200);
