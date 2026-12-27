/**
 * ask_user：向用户提问（agent 处理歧义/需要用户决策时）。
 *
 * 支持两种调用形态：
 *   · 多问题工作流（OpenCode `question` / Codex `request_user_input` 对等）：
 *     `questions: [{ question, header?, options: [{ label, description? }], multiple? }]`
 *     一次调用可包含多个问题，逐题作答（单选/多选/自定义），逐题返回 answers 矩阵。
 *   · 旧版单问题（保持兼容）：`{ question, options: string[], multiple? }`。
 *
 * 交互语义（TUI 面板 / Web 卡片 / mini 菜单）：
 *   · ↑/↓ 移动高亮 · 空格 勾选/取消（多选可勾多个；单选自动互斥）
 *   · 自定义行（末尾）：高亮到该行后直接键入内容（实时显示在行内）
 *   · Enter / 点击「✓ 确认」提交（多问题时推进到下一题并显示 1/N 进度）· Esc 取消
 * 非交互（管道）模式无法询问 → 返回取消（fail-safe，不阻塞任务）。
 *
 * 运行时注入（同 delegate 模式）：静态注册表不放该工具——execute 需要 ask 回调，
 * 由入口 attachRuntime 用 createAskUserTool(askUser, askQuestions) 组装进工具链。
 */
import type { Tool } from './types.js';

/**
 * 选项 → 展示文本（健壮归一化）：
 * 字符串原样；对象（模型偶发违反 schema 传 {label,value} 等）按常见字段提取，
 * 均不是纯字符串时兜底 JSON 序列化——绝不回退成 `[object Object]`。
 */
export function optionToText(o: unknown): string {
  if (typeof o === 'string') return o;
  if (typeof o === 'number' || typeof o === 'boolean') return String(o);
  if (o && typeof o === 'object') {
    const obj = o as Record<string, unknown>;
    for (const key of ['label', 'title', 'text', 'name', 'value', 'content', 'option']) {
      const v = obj[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'number') return String(v);
    }
    try {
      return JSON.stringify(o); // 兜底：至少展示内容而非 [object Object]
    } catch {
      /* 序列化失败走下方 String */
    }
  }
  return String(o);
}

/** 提问选项（label 展示文本；description 补充说明，Web/TUI 可显示） */
export interface AskOption {
  label: string;
  description?: string;
}

/** 单个问题（多问题工作流的一项） */
export interface AskQuestion {
  question: string;
  /** 极短标签（≤30 字符，header/progress 展示） */
  header?: string;
  options: AskOption[];
  multiple: boolean;
  /** 是否允许自定义输入（默认 true；OpenCode 恒有 Type your own answer） */
  custom?: boolean;
}

export interface AskResult {
  /** 用户的选择（多选时 = choices 的文本连接，如「A、B」；单选 = 单个文本） */
  choice: string;
  /** true = 包含自定义输入（choice/choices 中的最后一段为自定义内容） */
  custom: boolean;
  /** 全部勾选内容（选项文本 + 自定义输入，按面板顺序） */
  choices: string[];
  /** 多问题工作流：每题答案（每题数组；旧单问题可缺省） */
  answers?: string[][];
}

/** 旧版单问题回调（ConsoleOutput / TuiOutput / MiniOutput / WebOutput 实现 UI；null = 用户取消/无法交互） */
export type AskUserFn = (
  question: string,
  options: string[],
  multiple: boolean,
  signal?: AbortSignal
) => Promise<AskResult | null>;

/** 多问题批量回调（一次调用完成 1..N 题；返回 answers 矩阵；null = 取消） */
export type AskQuestionsFn = (questions: AskQuestion[], signal?: AbortSignal) => Promise<AskResult | null>;

/** 把旧版单问题参数规范化为 AskQuestion（UI 兼容包装） */
export function legacyAskQuestions(question: string, options: string[], multiple: boolean): AskQuestion[] {
  return [{
    question,
    options: options.map((label) => ({ label })),
    multiple,
    custom: true,
  }];
}

/** 构造多问题提交结果（UI 共用）：answers[i] = 第 i 题选中标签/自定义文本数组 */
export function buildAskResult(questions: AskQuestion[], answers: string[][]): AskResult {
  const normalized = questions.map((_, i) => Array.isArray(answers[i]) ? answers[i]!.filter(Boolean) : []);
  const flat: string[] = [];
  normalized.forEach((list) => flat.push(...list));
  const allOptionLabels = new Set(questions.flatMap((q) => q.options.map((o) => o.label)));
  return {
    choice: flat.join('、'),
    custom: flat.some((item) => !allOptionLabels.has(item)),
    choices: flat,
    answers: normalized,
  };
}

/** 归一化工具入参：支持 questions 批量（新）或 question/options/multiple（旧） */
export function normalizeAskQuestions(
  args: Record<string, unknown>
): { questions: AskQuestion[]; legacy: boolean } | { error: string } {
  if (Array.isArray(args.questions)) {
    const rawList = args.questions;
    if (rawList.length === 0) return { error: '错误：ask_user 的 questions 不能为空' };
    const questions: AskQuestion[] = [];
    for (const raw of rawList.slice(0, 6)) {
      if (!raw || typeof raw !== 'object') continue;
      const item = raw as Record<string, unknown>;
      const question = typeof item.question === 'string' ? item.question.trim() : '';
      if (!question) continue;
      const headerRaw = typeof item.header === 'string' ? item.header.trim() : '';
      const options: AskOption[] = [];
      if (Array.isArray(item.options)) {
        for (const o of item.options.slice(0, 6)) {
          if (o && typeof o === 'object') {
            const obj = o as Record<string, unknown>;
            const label = optionToText(obj).trim();
            const desc = typeof obj.description === 'string'
              ? obj.description.trim()
              : typeof obj.desc === 'string'
                ? obj.desc.trim()
                : '';
            if (label) options.push({ label, ...(desc ? { description: desc } : {}) });
          } else {
            const label = optionToText(o).trim();
            if (label) options.push({ label });
          }
        }
      }
      questions.push({
        question,
        ...(headerRaw ? { header: headerRaw.slice(0, 30) } : {}),
        options,
        multiple: item.multiple === true,
        custom: item.custom !== false,
      });
    }
    if (questions.length === 0) {
      return { error: '错误：ask_user 的 questions 每项需要非空 question' };
    }
    return { questions, legacy: false };
  }

  const question = String(args.question ?? '');
  const options = Array.isArray(args.options) ? args.options.map(optionToText).filter(Boolean) : [];
  const multiple = args.multiple === true;
  if (!question || options.length < 2) {
    return { error: '错误：ask_user 需要 question（非空）与至少 2 个 options（或使用 questions 数组）' };
  }
  return {
    legacy: true,
    questions: [{
      question,
      options: options.slice(0, 6).map((label) => ({ label })),
      multiple,
      custom: true,
    }],
  };
}

/** 多问题结果 → 模型内容（OpenCode question tool `toModelContent` 对等） */
export function formatAskAnswersResult(questions: AskQuestion[], answers: string[][]): string {
  const formatted = questions
    .map((q, i) => {
      const list = answers[i] ?? [];
      return `"${q.question}"="${list.length ? list.join(', ') : 'Unanswered'}"`;
    })
    .join(', ');
  return `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`;
}

/** 创建 ask_user 工具（运行时注入单题/批量提问回调；未注入 = 非交互，返回无法询问） */
export function createAskUserTool(askUser: AskUserFn | undefined, askQuestions?: AskQuestionsFn): Tool {
  return {
    name: 'ask_user',
    description:
      '向用户提问以消除歧义：当任务存在多种合理方案、需要用户偏好或决策时调用。' +
      '推荐使用 questions 数组一次提出多个问题（每题可含 header、options[{label, description}]、multiple 多选；' +
      '面板末尾恒有自定义输入）；也兼容旧参数 question + options（2-6 个字符串）+ multiple。' +
      '多问题会逐题显示进度（1/N），结果按题返回 answers。' +
      '注意：只有真正需要用户决策时才调用，不要为可自行判断的小事打扰用户。',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          description: '问题列表（多问题工作流：逐题作答，每题独立选项/单选多选）',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: '完整问题（一句话说清需要决策的内容）' },
              header: { type: 'string', description: '极短标签（≤30 字符，进度/表单标题）' },
              options: {
                type: 'array',
                maxItems: 6,
                description: '候选方案（可为空 = 纯自由输入）',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: '选项展示文本（1-5 词）' },
                    description: { type: 'string', description: '选项说明' },
                  },
                  required: ['label'],
                },
              },
              multiple: { type: 'boolean', description: '是否允许多选（默认 false）' },
              custom: { type: 'boolean', description: '是否允许自定义输入（默认 true）' },
            },
            required: ['question'],
          },
        },
        question: {
          type: 'string',
          description: '（旧版单问题）向用户提出的问题；多问题请优先使用 questions',
        },
        options: {
          type: 'array',
          items: { type: 'string' },
          minItems: 2,
          maxItems: 6,
          description: '（旧版单问题）候选方案列表（2-6 个）；多问题请用 questions[].options',
        },
        multiple: {
          type: 'boolean',
          description: '（旧版单问题）是否允许多选（默认 false）',
        },
      },
    },
    async execute(args) {
      const normalized = normalizeAskQuestions(args);
      if ('error' in normalized) return normalized.error;
      const { questions, legacy } = normalized;

      if (legacy) {
        const q = questions[0]!;
        const labels = q.options.map((o) => o.label);
        // 旧路径优先保持 askUser 3 参调用（既有测试/回调契约）
        if (!askUser && !askQuestions) return '用户无法输入（当前非交互式会话）——请根据已有信息自行决定并继续';
        const r = askUser
          ? await askUser(q.question, labels, q.multiple)
          : await askQuestions!(questions);
        if (!r) return '用户取消了提问——请根据已有信息自行决定并继续';
        if (r.custom && r.choice) return `用户选择了：${r.choice}（含自定义输入）`;
        return r.choice ? `用户选择了选项：${r.choice}` : '用户未选择任何选项——请根据已有信息自行决定并继续';
      }

      if (!askQuestions && !askUser) {
        return '用户无法输入（当前非交互式会话）——请根据已有信息自行决定并继续';
      }
      let result: AskResult | null;
      if (askQuestions) {
        result = await askQuestions(questions);
      } else {
        // 兼容旧 UI：逐题串行询问并汇总 answers
        const answers: string[][] = [];
        result = null;
        let cancelled = false;
        for (const q of questions) {
          const r = await askUser!(q.question, q.options.map((o) => o.label), q.multiple);
          if (!r) { cancelled = true; break; }
          answers.push(Array.isArray(r.choices) ? r.choices.slice() : (r.choice ? [r.choice] : []));
        }
        if (!cancelled) result = buildAskResult(questions, answers);
      }
      if (!result) return '用户取消了提问——请根据已有信息自行决定并继续';
      const answers = result.answers && result.answers.length === questions.length
        ? result.answers
        : questions.map((_, i) => (i === 0 ? (result!.choices ?? []) : []));
      return formatAskAnswersResult(questions, answers);
    },
  };
}
