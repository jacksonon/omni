/**
 * 上下文管理：让长对话与多文件任务在有限的上下文窗口里跑得更久。
 *
 * 四条策略（各自独立开关，由 config 注入，入口层统一调用）：
 *   0. **全局记忆**（globalAgentsFile）：~/.config/omni/AGENTS.md（尊重 XDG_CONFIG_HOME）
 *      ——跨项目共享的用户偏好/习惯，所有会话首轮加载，排在项目记忆之前（级联：
 *      项目可覆盖/细化全局，与配置体系「低→高」优先级语义一致）；
 *   1. **项目记忆 AGENTS.md**（agentsFile）：跨会话共享的项目记忆——每次会话首轮
 *      **嵌套加载所有层级的 AGENTS.md**（从 cwd 向上到 git 根/home 边界，每目录一层）：
 *      外层（项目根）整体约定 + 内层（子目录）局部约定，各生成一条 system 消息，
 *      越贴近 cwd 的层级排在越后面、离用户消息越近、权重越高（可覆盖/细化外层）；
 *   2. **相关文件选择性加载**（preloadFiles）：任务文本里出现的现有文件路径
 *      （`src/foo.ts` 等）→ 首轮前把内容预载进上下文（系统消息），模型无需
 *      先 read_file 就能看到关键文件；超限/不存在的路径自动跳过。
 *   3. **长对话摘要压缩**（summarizeAt）：消息数超过阈值时，把最旧的完整回合
 *      压成一段摘要（独立轻量 LLM 调用），保留最近 summarizeWindow 条原文——
 *      交互模式长会话不再因上下文撑爆而丢失早期信息。
 *
 * 安全边界：摘要绝不切开「assistant 工具调用 ↔ 其 tool 结果」的配对
 * （findSummarizeSplit 回退到完整回合边界）；压缩失败静默跳过（不打扰对话）。
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type OpenAI from 'openai';
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions';
import {
  GLOBAL_MEMORY_PREFIX,
  globalMemoryMessage,
  loadGlobalMemory,
  loadProjectMemory,
  MEMORY_PREFIX,
  memoryMessage,
} from './memory.js';
import { topicsMatchingTask } from './memory-topics.js';
import { discoverSkills, skillMessage, SKILL_PREFIX } from './skill.js';
import { buildRepoMap } from './repomap.js';
import { repairToolPairing } from './messages.js';
import type { EventRecorder } from './events.js';
import type { HookRunner } from '../hooks/index.js';

export interface ContextOptions {
  /** 会话级工作目录（缺省 process.cwd()；Web 多会话/worktree 绑定） */
  cwd?: string;
  /** 是否加载全局记忆 ~/.config/omni/AGENTS.md（跨项目共享；默认 true） */
  globalAgentsFile?: boolean;
  /** 是否加载项目记忆 AGENTS.md（跨会话共享；默认 true） */
  agentsFile?: boolean;
  /** 会话结束时把新表达的偏好自动追加进全局记忆（默认 true；供交互退出钩子读取） */
  autoMemory?: boolean;
  /** 消息数超过该值才触发摘要压缩（0 = 关闭；默认 40） */
  summarizeAt?: number;
  /** 压缩时保留最近多少条消息原文（默认 8） */
  summarizeWindow?: number;
  /** 是否预载任务文本中出现的相关文件（默认 true） */
  preloadFiles?: boolean;
  /** 是否启用技能（SKILL.md）发现与注入（默认 true） */
  skills?: boolean;
  /** 最多预载文件数（默认 5） */
  preloadMaxFiles?: number;
  /** 单文件预载字节上限（默认 30KB） */
  preloadMaxBytes?: number;
  /** 是否注入代码库结构感知地图（repo map；默认 true） */
  repoMap?: boolean;
  /** repo map 符号上限（默认 200） */
  repoMapMaxSymbols?: number;
  /** 模型上下文窗口（token；1.0 P1-4）：已知时按占比触发摘要压缩 */
  contextLimit?: number;
  /** 压缩触发占比（1.0 P1-4，默认 0.7）：估算 token > contextLimit × ratio 时触发 */
  compressRatio?: number;
  /** Hooks 运行器（PreCompact：压缩前 fire-and-forget；attachRuntime 注入） */
  hooks?: HookRunner;
}

/** 上下文脚手架消息前缀（会话改绑 workspace/worktree 时需要清掉旧 cwd 生成的注入） */
export const CONTEXT_SCAFFOLD_PREFIXES = [
  '[项目记忆',
  '[全局记忆',
  '[已按任务预载',
  '[已发现技能',
  '[项目结构地图',
  '[MCP server instructions',
] as const;

/** 移除会话内所有上下文脚手架 system 消息（保留普通对话/工具消息） */
export function stripContextScaffold<T extends ChatCompletionMessageParam>(messages: T[]): T[] {
  return messages.filter((m) => {
    if (m.role !== 'system' || typeof m.content !== 'string') return true;
    return !CONTEXT_SCAFFOLD_PREFIXES.some((p) => (m.content as string).startsWith(p));
  });
}

/** 预载消息内容前缀（同内容重复判断 / 调试识别用） */
const PRELOAD_PREFIX = '[已按任务预载相关文件';

/** repo map 消息前缀（渐进披露/调试识别用） */
const REPO_MAP_PREFIX = '[项目结构地图';

/** 常见源码/配置扩展名（出现在任务文本里且存在 → 视为相关文件） */
const FILE_RE = /[\w./~-]+\.(?:tsx?|jsx?|mjs|cjs|jsonc?|md|py|go|rs|java|c|cpp|h|hpp|sh|yml|yaml|toml|css|html|vue|svelte|sql|txt)\b/g;

/**
 * 从任务文本提取相关文件并读取内容（过滤：存在 + 是文件 + 未超字节上限）。
 * 返回相对路径（对 cwd）与内容；无匹配或全部不可读时返回空数组。
 */
export async function selectRelevantFiles(
  task: string,
  maxFiles: number,
  maxBytes: number,
  cwd = process.cwd()
): Promise<{ path: string; content: string }[]> {
  const out: { path: string; content: string }[] = [];
  const seen = new Set<string>();
  const candidates = [...new Set(task.match(FILE_RE) ?? [])];
  for (const raw of candidates) {
    if (out.length >= maxFiles) break;
    // 去掉引号/包裹符与结尾标点（`"src/foo.ts"` / `src/foo.ts.`）
    const clean = raw.replace(/^['"`(]+/, '').replace(/['"`),.;:!?]+$/, '').replace(/^\.\//, '');
    if (!clean || path.basename(clean).startsWith('.')) continue; // 空 / 隐藏文件（.gitignore 噪音）
    const abs = path.resolve(cwd, clean);
    if (seen.has(abs)) continue;
    seen.add(abs);
    try {
      const st = await stat(abs);
      if (!st.isFile() || st.size > maxBytes) continue;
      const content = await readFile(abs, 'utf8');
      out.push({ path: clean, content: content.slice(0, maxBytes) });
    } catch {
      // 不存在 / 不可读 → 跳过（静默，不打扰）
    }
  }
  return out;
}

/**
 * 图片提及（codex composer 图片附件的 mini 版）：`@photo.png` 这类文本引用本身对模型
 * 是死引用（FILE_RE 文本白名单不会预载；read_file 读二进制也是乱码），这里转成
 * vision parts 随用户消息发出。无 vision 模型的报错由 loop 的 modalities 前置校验负责。
 */
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
};

/** 图片路径判定（扩展名，大小写不敏感；svg 按文本走，不在此列） */
export function isImagePath(p: string): boolean {
  const m = /\.([A-Za-z0-9]+)$/.exec(p.trim());
  return !!m && m[1]!.toLowerCase() in IMAGE_MIME;
}

/** @ 提及捕获（`@` 前不能是词字符——排除 `a@b.com` 这类邮箱；到空白或下一个 @ 为止） */
const MENTION_RE = /(?<![\w@])@([^\s@]+)/g;

/** 单张图片上限 8MB（base64 膨胀约 1/3）；单条消息最多 4 张 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_FILES = 4;

export interface ImageAttachment {
  /** 提及原文里的相对路径（展示/回显用） */
  path: string;
  /** vision part 用 data URL */
  dataUrl: string;
}

/**
 * 单个图片文件 → vision 附件（存在 + 是文件 + 大小内；不符返回 null 静默跳过）。
 * -i/--image 显式路径与 @提及 共用（codex exec -i 对等）。
 */
export async function loadImageAttachment(
  absPath: string,
  displayPath: string,
  maxBytes = MAX_IMAGE_BYTES
): Promise<ImageAttachment | null> {
  try {
    const st = await stat(absPath);
    if (!st.isFile() || st.size > maxBytes) return null;
    const buf = await readFile(absPath);
    const m = /\.([A-Za-z0-9]+)$/.exec(displayPath.trim());
    const mime = m ? IMAGE_MIME[m[1]!.toLowerCase()] : undefined;
    if (!mime) return null;
    return { path: displayPath, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
  } catch {
    return null;
  }
}

/**
 * 从任务文本收集 @提及 的图片附件：存在 + 是文件 + 大小内 + 去重 + 上限。
 * 不存在/超限/非图片一律跳过（静默；文本 @引用 本身仍回显）。
 */
export async function collectImageAttachments(
  task: string,
  cwd = process.cwd(),
  maxFiles = MAX_IMAGE_FILES,
  maxBytes = MAX_IMAGE_BYTES
): Promise<ImageAttachment[]> {
  const out: ImageAttachment[] = [];
  const seen = new Set<string>();
  for (const m of task.matchAll(MENTION_RE)) {
    if (out.length >= maxFiles) break;
    // 去引号/包裹符与结尾标点（与 selectRelevantFiles 同口径）
    const clean = (m[1] ?? '').replace(/^['"`(]+/, '').replace(/['"`),.;:!?，。）」]+$/, '').replace(/^\.\//, '');
    if (!clean || !isImagePath(clean)) continue;
    const abs = path.resolve(cwd, clean);
    if (seen.has(abs)) continue;
    seen.add(abs);
    const att = await loadImageAttachment(abs, clean, maxBytes);
    if (att) out.push(att);
  }
  return out;
}

/** 用户消息（含 vision parts 组装；无图片时保持纯文本，避免改变原有形状） */
export function userMessageWithImages(text: string, images: ImageAttachment[]): ChatCompletionMessageParam {
  if (images.length === 0) return { role: 'user', content: text };
  return {
    role: 'user',
    content: [
      { type: 'text', text },
      ...images.map((img) => ({ type: 'image_url' as const, image_url: { url: img.dataUrl } })),
    ],
  };
}

/** 预载文件 → 注入消息（系统消息；循环会把自己的 SYSTEM_PROMPT 放在最前） */
function preloadMessage(files: { path: string; content: string }[]): ChatCompletionMessageParam {
  const body = files
    .map((f) => `### ${f.path}\n\`\`\`\n${f.content}\n\`\`\``)
    .join('\n\n');
  return {
    role: 'system',
    content: `${PRELOAD_PREFIX}，供参考；需要完整内容请用 read_file 定向读取]\n${body}`,
  };
}

/**
 * 计算摘要切分点：messages 前 split 条压缩成摘要，保留后 keepTail 条原文。
 * 安全边界：split 处若前一条是带 tool_calls 的 assistant 消息，则回退到该消息
 * 起点（把「assistant 工具调用 + 其 tool 结果」整组留在 tail），绝不切开配对。
 * 返回 -1 = 不值得压缩（消息太少）。
 */
export function findSummarizeSplit(
  messages: ChatCompletionMessageParam[],
  keepTail: number
): number {
  let split = messages.length - keepTail;
  if (split <= 2) return -1; // 太短：头部没有完整回合可压
  // ① 切点落在并行工具组中间（assistant + tool1 | tool2）→ 回退到该组第一条 tool。
  //    否则 tail 以无主 tool 消息开头，网关 400（"role 'tool' must be a response to a
  //    preceding message with 'tool_calls'"）。
  while (split > 0 && messages[split]?.role === 'tool') split--;
  // ② 切点前一跳是 assistant 工具调用 → 其 tool 结果紧跟其后（在 tail），配对会被切开——
  // 把 assistant 连同结果整组回退留 tail（head 只到上一个完整回合边界）。
  // 只查边界一跳：head 内部更早的完整回合不受影响。
  const prev = messages[split - 1];
  if (
    prev?.role === 'assistant' &&
    'tool_calls' in prev &&
    prev.tool_calls &&
    prev.tool_calls.length > 0
  ) {
    split -= 1;
  }
  return split >= 2 ? split : -1;
}

const SUMMARY_SYSTEM_PROMPT =
  '把以下 Agent 对话压缩成要点摘要（中文，200 字以内）。保留：用户需求、已执行的工具与结论、' +
  '未完成事项、关键路径/命令。只输出摘要本身，不要任何前缀。';

/**
 * 估算一段消息序列的 token 数（轻量启发式）：CJK 字符 ≈ 1 token/字，
 * 其它 ≈ 4 字符/token。用于「按模型上下文窗口占比触发压缩」（不追求精确，
 * 只要比消息数阈值更早感知膨胀即可——真实 tokenizer 是重依赖，刻意不引入）。
 */
export function estimateContextTokens(messages: ChatCompletionMessageParam[]): number {
  let cjk = 0;
  let other = 0;
  const scan = (s: string): void => {
    for (const ch of s) {
      if (/[\u3000-\u9fff\uff00-\uffef]/.test(ch)) cjk++;
      else other++;
    }
  };
  for (const m of messages) {
    if (typeof m.content === 'string') scan(m.content);
    else if (Array.isArray(m.content)) scan(JSON.stringify(m.content));
    if ('tool_calls' in m && Array.isArray((m as { tool_calls?: unknown }).tool_calls)) {
      scan(JSON.stringify((m as { tool_calls?: unknown }).tool_calls));
    }
  }
  return cjk + Math.ceil(other / 4);
}

/**
 * 工具结果清理（1.0 P1-4，opencode clear_tool_uses 等价）：保留最近 keepLast 条
 * 工具结果原文，更早的折成一行占位（`[工具结果已清理：原 N 字符…]`）。
 * **不动 assistant 的 tool_calls**（配对完整性约束），只缩短 tool 消息正文——
 * 早期工具的原始输出对后续推理价值低，但常占掉一半以上上下文。
 * 返回被清理的条数。
 */
export function foldOldToolResults(messages: ChatCompletionMessageParam[], keepLast = 8): number {
  // 从尾向前收集 tool 消息下标
  const toolIdx: number[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'tool') toolIdx.push(i);
  }
  let folded = 0;
  for (let k = keepLast; k < toolIdx.length; k++) {
    const m = messages[toolIdx[k]!]!;
    if (typeof m.content === 'string' && !m.content.startsWith('[工具结果已清理')) {
      const len = m.content.length;
      messages[toolIdx[k]!] = { ...m, content: `[工具结果已清理：原 ${len} 字符。早期工具输出已被清理以释放上下文；其关键结论已体现在后续对话中，如需原始内容请重新读取。]` };
      folded++;
    }
  }
  return folded;
}

/**
 * 长对话摘要压缩：消息数超过 summarizeAt 时，把最旧完整回合压成一条 system 摘要。
 * 就地修改 messages；压缩失败（网络/无 Key）静默返回（不打扰对话）。
 * recorder：轨迹事件记录器（可选）——压缩成功时记录 compact 事件。
 */
export async function summarizeContext(
  client: OpenAI,
  model: string,
  messages: ChatCompletionMessageParam[],
  opts: ContextOptions,
  recorder?: EventRecorder
): Promise<void> {
  // 触发条件（1.0 P1-4 压缩 2.0）：消息数阈值（原逻辑）**或** 估算 token 超过
  // 模型上下文窗口 × 占比（contextLimit 已知时）——两者取先到。
  const threshold = opts.summarizeAt ?? 0;
  const limit = opts.contextLimit;
  const ratio = opts.compressRatio ?? 0.7;
  let overRatio = false;
  if (limit && limit > 0) {
    overRatio = estimateContextTokens(messages) > limit * ratio;
  }
  const overCount = threshold > 0 && messages.length > threshold;
  if (!overCount && !overRatio) return;
  // 先做工具结果折叠（clear_tool_uses 等价）：早期工具原文折成占位，
  // 可能直接把 token 压回阈值以下——折叠后不再超限则跳过 LLM 摘要（省一次往返）
  foldOldToolResults(messages, 8);
  if (overRatio && !overCount && limit && estimateContextTokens(messages) <= limit * ratio) {
    recorder?.compact(0); // 轨迹：记录一次纯折叠压缩
    return;
  }
  const split = findSummarizeSplit(messages, opts.summarizeWindow ?? 8);
  if (split < 0) return;
  // 开头连续 system 消息（项目记忆 AGENTS.md / 预载文件等上下文脚手架）**不压缩**：
  // 它们是跨轮共享的项目知识，若被折叠进摘要，长会话会丢失项目记忆。
  // 摘要只覆盖从首个非 system 消息到 split 的对话区，脚手架保持在原位。
  let headStart = 0;
  while (headStart < split && messages[headStart].role === 'system') headStart++;
  if (headStart >= split) return; // 全是 system（不应发生）→ 不压缩
  // Hooks：PreCompact——压缩真正发生前 fire-and-forget（可归档/通知；失败静默）
  opts.hooks?.preCompact(messages.length);
  const head = messages.slice(headStart, split);
  // 摘要请求本身也不能带悬空配对（旧会话历史可能已损坏）——非破坏性清洗后发送
  const summary = await summarizeMessages(client, model, repairToolPairing(head));
  if (!summary) return; // 失败静默
  messages.splice(headStart, split - headStart, { role: 'system', content: `[历史对话摘要]\n${summary}` });
  recorder?.compact(split - headStart); // 轨迹：压缩移除 N 条
  opts.hooks?.postCompact(summary.length); // PostCompact（1.0 P1-1）：fire-and-forget
}

/** `/recap` 按需会话摘要（codex Recap 对等）：只读——打印用，不压缩、不改历史。
 * 复用压缩同款独立 LLM 调用（mock 识别同前缀，离线可测）；无实质对话内容返回 null。 */
export async function recapConversation(
  client: OpenAI,
  model: string,
  messages: ChatCompletionMessageParam[]
): Promise<string | null> {
  const convo = messages.filter((m) => {
    if (m.role !== 'user' && m.role !== 'assistant') return false;
    const t = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
    return t.trim().length > 0;
  });
  if (convo.length === 0) return null;
  return summarizeMessages(client, model, convo);
}

/** 独立轻量 LLM 调用（流式与主循环一致，兼容各家网关）；失败返回 null */
async function summarizeMessages(
  client: OpenAI,
  model: string,
  head: ChatCompletionMessageParam[]
): Promise<string | null> {
  const transcript = head
    .map((m) => {
      const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      return `${m.role}: ${content.slice(0, 500)}`;
    })
    .join('\n');
  try {
    const stream = await client.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: SUMMARY_SYSTEM_PROMPT },
        { role: 'user', content: transcript },
      ],
      stream: true,
      max_tokens: 300,
    });
    let text = '';
    for await (const chunk of stream) {
      text += chunk.choices[0]?.delta?.content ?? '';
      if (text.length > 2000) break;
    }
    const t = text.trim();
    return t || null;
  } catch {
    return null;
  }
}

/**
 * 上下文准备（入口在每轮用户输入后调用）：
 *   1. 静态脚手架前缀（首轮尚未注入时构建，严格按照「静态优先」层级排列，最大化 Prompt Cache 命中率）：
 *      - 全局记忆（~/.config/omni/AGENTS.md）
 *      - 项目记忆（嵌套 AGENTS.md：外层靠 system、内层贴近 user 权重最高）
 *      - 代码库结构感知地图（repo map）
 *      - 静态确定性技能清单（skills）
 *   2. 动态任务上下文（放在静态层之后，避免破坏公共前缀）：
 *      - 任务命中全局记忆主题（topics）
 *      - 任务相关文件预载（preloadFiles）
 *   3. 长对话做摘要压缩。
 */
export async function prepareContext(
  client: OpenAI,
  model: string,
  messages: ChatCompletionMessageParam[],
  opts: ContextOptions,
  recorder?: EventRecorder
): Promise<void> {
  if (messages.length === 0) return;
  const cwd = opts.cwd ?? process.cwd();

  const staticScaffold: ChatCompletionMessageParam[] = [];
  const dynamicScaffold: ChatCompletionMessageParam[] = [];

  // 1) 全局记忆：跨项目共享；每轮刷新主题索引中的适用性状态。
  const globalFile = opts.globalAgentsFile !== false;
  const hasGlobal = messages.some(
    (m) => typeof m.content === 'string' && m.content.startsWith(GLOBAL_MEMORY_PREFIX)
  );
  if (globalFile) {
    const mem = await loadGlobalMemory(cwd);
    if (mem) {
      const fresh = globalMemoryMessage(mem);
      if (!hasGlobal) staticScaffold.push(fresh);
      else {
        const index = messages.findIndex((m) => typeof m.content === 'string' && m.content.startsWith(GLOBAL_MEMORY_PREFIX));
        messages[index] = fresh;
      }
    }
  }

  // 2) 项目记忆 AGENTS.md：跨会话共享，首轮注入一次
  //    嵌套多层级：loadProjectMemory 返回 [内层, …, 外层]（从内到外），
  //    反转为 [外层, …, 内层] 注入——外层靠 system prompt、内层贴近 user 权重最高
  const agentsFile = opts.agentsFile !== false;
  const hasMemory = messages.some(
    (m) => typeof m.content === 'string' && m.content.startsWith(MEMORY_PREFIX)
  );
  if (agentsFile && !hasMemory) {
    const mems = await loadProjectMemory(cwd);
    for (const mem of [...mems].reverse()) {
      staticScaffold.push(memoryMessage(mem));
    }
  }

  // 3) 代码库结构感知（repo map，P1）：首轮注入一次紧凑符号地图
  const repoMap = opts.repoMap !== false;
  const hasRepoMap = messages.some(
    (m) => typeof m.content === 'string' && m.content.startsWith(REPO_MAP_PREFIX)
  );
  if (repoMap && !hasRepoMap) {
    const map = await buildRepoMap(cwd, { maxSymbols: opts.repoMapMaxSymbols ?? 200 });
    if (map) {
      staticScaffold.push({ role: 'system', content: `${REPO_MAP_PREFIX}，供快速了解项目结构]\n${map}` });
    }
  }

  // 4) 技能清单：跨会话共享（SKILL.md 已安装），静态按名称字典序排列
  const skillsFile = opts.skills !== false;
  const hasSkills = messages.some(
    (m) => typeof m.content === 'string' && m.content.startsWith(SKILL_PREFIX)
  );
  if (skillsFile && !hasSkills) {
    const skills = await discoverSkills(cwd);
    if (skills.length > 0) {
      staticScaffold.push(skillMessage(skills));
    }
  }

  // 5) 动态任务主题匹配：任务命中主题 glob 时内联
  // 每轮替换动态主题，避免同一会话修改文件后继续使用旧的适用性状态。
  for (let i = messages.length - 1; i >= 0; i--) {
    if (typeof messages[i]!.content === 'string' && (messages[i]!.content as string).startsWith('[全局记忆主题')) messages.splice(i, 1);
  }
  if (globalFile) {
    const lastUserForTopics = [...messages].reverse().find((m) => m.role === 'user');
    const taskText0 =
      lastUserForTopics && typeof lastUserForTopics.content === 'string' ? lastUserForTopics.content : undefined;
    const matched = await topicsMatchingTask(taskText0, 3, 4 * 1024, cwd);
    if (matched.length > 0) {
      const body = matched.map((m) => `### ${m.topic}\n${m.content}`).join('\n\n');
      dynamicScaffold.push({ role: 'system', content: `[全局记忆主题（任务命中自动加载）]\n${body}` });
    }
  }

  // 6) 任务相关文件预载：按任务文本预载相关文件
  const preload = opts.preloadFiles !== false;
  const hasPreload = messages.some(
    (m) => typeof m.content === 'string' && m.content.startsWith(PRELOAD_PREFIX)
  );
  if (preload && !hasPreload) {
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    if (lastUser && typeof lastUser.content === 'string') {
      const files = await selectRelevantFiles(
        lastUser.content,
        opts.preloadMaxFiles ?? 5,
        opts.preloadMaxBytes ?? 30 * 1024,
        cwd
      );
      if (files.length > 0) dynamicScaffold.push(preloadMessage(files));
    }
  }

  // 一次性将按「静态 -> 动态」排好序的脚手架消息注入到消息头部
  const allScaffold = [...staticScaffold, ...dynamicScaffold];
  if (allScaffold.length > 0) {
    messages.unshift(...allScaffold);
  }

  // 7) 长对话做摘要压缩
  await summarizeContext(client, model, messages, opts, recorder);
}
