/**
 * 编排流水线（第六节 P2「动态工作流轻量版」+「/goal 目标机制」+「agent teams 并行协调」）。
 *
 * 固定 pipeline（对标 Claude Code dynamic workflows / Qwen Code 的轻量版，暂不支持
 * 模型写 JS 脚本）：
 *   · /orchestrate——fan-out 并行 delegate（多个 worker 子代理，可选按已定义
 *     SubagentDef 分工）→ 汇总器合并 → 对抗审查员找漏洞 → 输出「综合 + 审查」结论；
 *   · /goal（别名 /loop）——**目标机制**：循环执行直至目标达成。缺省由「目标拆解器」
 *     LLM 从目标自动推导 2-3 条可验证验收标准（--accept 显式指定可跳过）；
 *     每轮迭代 = 一个 worker 子代理（带目标 + 验收标准 + 上一轮结果与判定反馈），
 *     「验收判定器」LLM 检查是否达标，不满足的理由反馈进下一轮，上限 --max（默认 5）防失控。
 *
 * 与既有能力复用：worker 走 runSubagent（隔离上下文 + 共用安全闸 + 进度事件），
 * 汇总/审查/验收是独立轻量 LLM 请求（不进 messages 历史，对标 /review）。
 * 三个固定角色（worker / 汇总器 / 对抗审查员 / 验收判定器）的 system 提示词前缀
 * 被 mock server 识别，离线 e2e 可用固定输出验证。
 */
import type OpenAI from 'openai';
import { runSubagent, resumeSubagent, nextSubagentId } from './subagent.js';
import { ensureRegistry, type SubagentRecord } from './subagent-registry.js';
import { parseWorkflowPlan, planBatches, ensureTeam } from './team.js';
import type { SubagentDef } from './subagent-defs.js';
import type { RunOptions, SubagentEvent } from './types.js';
import type { EventRecorder } from './events.js';
import { formatToolCall } from '../output/format.js';

/**
 * worker 进度事件汇聚：UI 回调（Output.onSubagentEvent）+ 轨迹记录器（/trace 账本）——
 * 与 delegate 工具的 onEvent 同语义（编排 worker 直接跑 runSubagent，这里补记轨迹）。
 */
function workerEvent(rec: EventRecorder | undefined, cb: ((ev: SubagentEvent) => void) | undefined) {
  return (ev: SubagentEvent): void => {
    cb?.(ev);
    if (!rec) return;
    if (ev.type === 'start') rec.subagentStart(ev.id, ev.parentId, ev.depth, ev.name, ev.task ?? '');
    else if (ev.type === 'step') rec.subagentStep(ev.id, ev.depth, ev.step ?? 0, ev.maxSteps ?? 0);
    else if (ev.type === 'end') rec.subagentEnd(ev.id, ev.depth, ev.status === 'ok', ev.summary ?? '', ev.steps ?? 0, ev.durationMs ?? 0);
  };
}

/**
 * 编排 worker 线程注册（Agent View / 子代理任务中心）：编排直驱 runSubagent 不经
 * delegate 工具，这里补齐线程记录 + 续跑闭包，让 /tasks 面板也能钻取/追问/停止编排 worker。
 * 返回注册表（调用方把它透传给 runSubagent 的 registry 字段）。
 */
function registerWorker(
  runOpts: RunOptions | undefined,
  rec: SubagentRecord,
  ctx: {
    client: OpenAI;
    model: string;
    tools: import('../tools/types.js').Tool[];
    gate: import('../safety/index.js').Safety;
    hooks?: RunOptions['hooks'];
    maxSteps?: number;
    permission?: import('../safety/index.js').PermissionTier;
    auditLog?: boolean;
    requestApproval?: RunOptions['requestApproval'];
    autoReview?: RunOptions['autoReview'];
    team?: RunOptions['team'];
    onEvent: (ev: SubagentEvent) => void;
  }
): import('./subagent-registry.js').SubagentRegistry {
  const registry = ensureRegistry(runOpts);
  const ctrl = new AbortController();
  rec.controller = ctrl;
  const resume = async (followUp: string): Promise<string> => {
    const c2 = new AbortController();
    rec.controller = c2;
    return resumeSubagent(ctx.client, ctx.model, rec, followUp, {
      tools: ctx.tools,
      gate: ctx.gate,
      maxSteps: ctx.maxSteps,
      hooks: ctx.hooks,
      permission: ctx.permission,
      auditLog: ctx.auditLog,
      requestApproval: ctx.requestApproval,
      summarize: formatToolCall,
      name: rec.name,
      onEvent: ctx.onEvent,
      id: rec.id,
      parentId: rec.parentId,
      depth: rec.depth,
      signal: c2.signal,
      model: ctx.model,
      ...(rec.effort ? { effort: rec.effort } : {}),
      ...(ctx.autoReview ? { autoReview: ctx.autoReview } : {}),
      ...(ctx.team ? { team: ctx.team } : {}),
      registry,
    });
  };
  registry.register({ record: rec, resume });
  return registry;
}

/** worker 子代理系统提示（mock server 按此前缀识别返回固定结果） */
export const ORCHESTRATE_WORKER_PREFIX = '你是 Omni 编排流水线的一个子代理';const WORKER_PROMPT =
  `${ORCHESTRATE_WORKER_PREFIX}（worker），从指定角度独立完成任务。` +
  '只完成分配给你的角度，不越界；完成后用简洁中文总结结果。\n角度：';

/** 汇总器系统提示（mock 识别前缀） */
export const COMBINE_PREFIX = '把以下多个子代理的独立结果汇总';
const COMBINE_SYSTEM = `${COMBINE_PREFIX}成一份统一结论（去重、合并、标出分歧与共识）。直接输出结论，不要复述要求。`;

/** 对抗审查员系统提示（mock 识别前缀） */
export const REVIEW_PREFIX = '你是 Omni 编排的对抗审查员';
const REVIEW_SYSTEM =
  `${REVIEW_PREFIX}。审查以下综合结果，指出潜在问题、遗漏与风险，并给出具体改进建议。` +
  '先列问题，再给建议，最后一行给出「总体结论：可采纳 / 需修正」。';

/** 验收判定器系统提示（mock 识别前缀） */
export const GOAL_PREFIX = '你是 Omni 验收判定器';
const GOAL_SYSTEM = `${GOAL_PREFIX}。判定以下结果是否满足验收标准，只回答「满足」或「不满足」，并附一句理由。`;

/** 目标拆解器系统提示（mock 识别前缀）：缺省从目标自动推导验收标准（用户不必手写） */
export const GOAL_ACCEPT_PREFIX = '你是 Omni 目标拆解器';
const GOAL_ACCEPT_SYSTEM =
  `${GOAL_ACCEPT_PREFIX}。从给定目标提炼 2-3 条可验证的验收标准（可检查、可判断的具体条款），` +
  '直接列出标准，不要复述目标。';

/** 默认最大迭代次数（防失控） */
const MAX_ITERATIONS = 5;

/** 流式输出通道：推导/验收判定等 LLM 调用逐字展示（TUI 累积 meta 行 / CLI stdout 内联打印） */
export interface StreamSink {
  /** 开启新段落：prefix 立即显示，随后 chunk 逐字追加 */
  start(prefix: string): void;
  /** 追加一段内容（LLM 的 delta.content） */
  chunk(text: string): void;
  /** 结束段落（TUI 收尾 / CLI 换行） */
  end(): void;
}

/** 编排进度回调（TUI 对话流 / CLI stdout；worker 进度事件可复用 Output.onSubagentEvent） */
export interface PipelineCallbacks {
  /** 状态/进度行 */
  log(text: string): void;
  /** 等待一帧（TUI session.paint；CLI no-op） */
  tick?(): Promise<void>;
  /** 流式输出通道：每个 LLM 流式段（推导/验收判定）开始时调用一次，返回 sink 持续接收 */
  onStream?(): StreamSink;
  /** 子代理进度事件（复用 Output.onSubagentEvent 链路 / CLI dim 行） */
  onSubagentEvent?(ev: SubagentEvent): void;
}

/** 一次流式 LLM 请求并累积正文（汇总/审查/验收判定等编排内调用共用；不进历史） */
async function completeText(
  client: OpenAI,
  model: string,
  system: string,
  user: string,
  maxTokens?: number,
  onChunk?: (text: string) => void
): Promise<string> {
  let content = '';
  try {
    const stream = await client.chat.completions.create({
      model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      stream: true,
      ...(maxTokens ? { max_tokens: maxTokens } : {}),
    });
    for await (const chunk of stream) {
      const d = chunk.choices[0]?.delta;
      if (d?.content) {
        content += d.content;
        onChunk?.(d.content);
      }
    }
  } catch (err: any) {
    return `（请求失败：${err?.message ?? err}）`;
  }
  return content.trim();
}

/** 解析 /orchestrate 与 /goal 的参数（任务 + 可选 --agents a,b,c / --accept <验收标准> / --max N / --parallel N / --pipeline） */
export function parsePipelineArgs(
  raw: string
): { task: string; agents?: string[]; accept?: string; parallel?: number; max?: number; pipeline?: boolean } {
  const agentsM = raw.match(/--agents\s+([\w,-]+)/);
  // --accept = 显式验收标准（/goal；缺省由目标拆解器自动推导）
  const acceptM = raw.match(/--accept\s+(.+?)(?=\s+--|$)/);
  const parallelM = raw.match(/--parallel\s+(\d+)/);
  const maxM = raw.match(/--max\s+(\d+)/);
  const pipeline = /(^|\s)--pipeline(\s|$)/.test(raw);
  // 任务 = 去掉已识别的 flag 段后的剩余文本（首段）
  let task = raw
    .replace(/--agents\s+[\w,-]+/, '')
    .replace(/--accept\s+.+?(?=\s+--|$)/, '')
    .replace(/--parallel\s+\d+/, '')
    .replace(/--max\s+\d+/, '')
    .replace(/(^|\s)--pipeline(\s|$)/, ' ')
    .trim();
  // 多 flag 时去掉重复空格
  task = task.replace(/\s{2,}/g, ' ').trim();
  const n = parallelM ? Number(parallelM[1]) : undefined;
  const m = maxM ? Number(maxM[1]) : undefined;
  return {
    task,
    agents: agentsM ? agentsM[1].split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    accept: acceptM ? acceptM[1].trim() : undefined,
    parallel: n && Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined,
    max: m && Number.isFinite(m) && m >= 1 ? Math.floor(m) : undefined,
    ...(pipeline ? { pipeline: true } : {}),
  };
}

/** 动态工作流规划器提示词（2026-09 DYN，对标 Claude Code Dynamic workflows 的轻量版） */
const WORKFLOW_PLANNER_SYSTEM =
  '你是多代理工作流规划器。把用户任务拆成 2-8 个步骤：相互独立的步骤并行（dependsOn 空），' +
  '有前后依赖的用 dependsOn 填写前序步骤序号（从 0 开始）。每步的 task 要自包含（worker 看不到原始对话），' +
  '写清目标、交付物与验收标准。可选 agent 字段指定已定义子代理名。' +
  '仅输出 JSON：{"steps":[{"title":"短标题","task":"完整任务描述","dependsOn":[0],"agent":"可选"}]}';

/** 默认 worker 角度（未指定 --agents 时按角度 fan-out——覆盖执行/逆向/边界三条线） */
const DEFAULT_ANGLES = ['正面推进：直接按任务目标完成', '逆向检查：从反例/失败模式出发审查方案', '边界探索：找遗漏场景与极端情况'];

/**
 * /orchestrate：fan-out 并行 delegate → 汇总 → 对抗审查。
 * workers：--agents a,b,c 时按已定义 SubagentDef 分工（各自 model/permission/tools/skills）；
 * 否则 N 个（默认 3，--parallel 可调）按角度 fan-out 的通用 worker。
 * 返回 { combined, review }——命令层把它们拼进面板/输出。
 */
export async function runOrchestrate(
  raw: string,
  defs: SubagentDef[] | undefined,
  opts: { client: OpenAI; model: string; runOpts: RunOptions } & PipelineCallbacks
): Promise<{ combined: string; review: string }> {
  const { task, agents, pipeline } = parsePipelineArgs(raw);
  if (!task) throw new Error('用法：/orchestrate <任务> [--agents a,b,c] [--parallel N]（缺省按 3 个角度并行）');
  const runOpts = opts.runOpts;
  // worker 模型路由（第六节 P1 architect/editor）：编排执行阶段用 editor 轻模型
  const workerModel = runOpts.editorModel ?? opts.model;
  // worker 可用工具：除 delegate 外的全部（含 MCP）；worker 内不嵌套（编排已并行）
  const workerTools = (runOpts.tools ?? []).filter((t) => t.name !== 'delegate');
  // 安全闸 / hooks 与主循环共用（审批/审计/enforcement 一致）
  const gate = runOpts.safetyGate;
  const hooks = runOpts.hooks;

  // 解析 --agents → 按定义的 SubagentDef 分工；否则按角度 fan-out
  let jobs: { label: string; def?: SubagentDef; prompt: string }[];
  if (agents && agents.length > 0) {
    const unknown = agents.filter((a) => !defs?.some((d) => d.name === a));
    if (unknown.length > 0) {
      throw new Error(
        `未找到子代理定义：${unknown.join('、')}。可用：${(defs ?? []).map((d) => d.name).join('、') || '（无）'}`
      );
    }
    jobs = agents.map((a) => ({
      label: a,
      def: defs!.find((d) => d.name === a),
      prompt: task,
    }));
  } else {
    jobs = DEFAULT_ANGLES.map((angle) => ({ label: `worker-角度`, def: undefined, prompt: `${angle}。\n任务：${task}` }));
  }
  if (!gate) throw new Error('安全闸未初始化（当前环境不可用）');

  /** 汇总 + 对抗审查（固定 pipeline 与动态工作流共用） */
  const combineAndReview = async (results: string[]): Promise<{ combined: string; review: string }> => {
    opts.log('├─ 汇总器合并…');
    await opts.tick?.();
    const combined = await completeText(
      opts.client,
      opts.model,
      COMBINE_SYSTEM,
      results.map((r, i) => `—— worker ${i + 1} ——\n${r}`).join('\n\n')
    );
    opts.log('├─ 对抗审查…');
    await opts.tick?.();
    const review = await completeText(opts.client, opts.model, REVIEW_SYSTEM, combined, 800);
    opts.log('╰─ 编排完成');
    return { combined, review };
  };

  // 动态工作流（2026-09 DYN）：除非 --pipeline 或显式 --agents，先让模型产出结构化计划，
  // 引擎按依赖分层执行（共享任务看板 + SendMessage）；计划解析失败回退固定 pipeline。
  if (!pipeline && (!agents || agents.length === 0)) {
    opts.log('├─ 规划：生成动态工作流计划…');
    await opts.tick?.();
    const planText = await completeText(
      opts.client,
      runOpts.architectModel ?? opts.model,
      WORKFLOW_PLANNER_SYSTEM,
      task,
      1200
    );
    const plan = parseWorkflowPlan(planText);
    if (plan) {
      opts.log(`├─ 计划：${plan.length} 步（依赖分层执行）`);
      const defsByName = new Map((defs ?? []).map((d) => [d.name, d]));
      const board = ensureTeam(runOpts);
      const taskIds = plan.map((s) => board.addTask(s.title, s.task.split('\n')[0]).id);
      const results: string[] = new Array(plan.length).fill('');
      for (const batch of planBatches(plan)) {
        const batchT0 = Date.now();
        opts.log(`│  ├─ 批次（${batch.length} 并行）：${batch.map((i) => `#${i + 1} ${plan[i].title}`).join('、')}`);
        await opts.tick?.();
        await Promise.all(
          batch.map(async (i) => {
            const step = plan[i];
            const deps = step.dependsOn ?? [];
            const depText = deps
              .map((d) => `—— 前置步骤 #${d + 1}（${plan[d].title}）结果 ——\n${results[d]}`)
              .join('\n\n');
            const def = step.agent ? defsByName.get(step.agent) : undefined;
            if (step.agent && !def) opts.log(`│  │  ⚠ 未找到子代理定义「${step.agent}」，改用通用 worker`);
            const id = nextSubagentId();
            const workerName = def?.name ?? `step${i + 1}`;
            board.updateTask(taskIds[i], { status: 'in_progress', owner: workerName });
            const prompt =
              `整体任务：${task}\n\n你的步骤（#${i + 1} ${step.title}）：${step.task}` +
              (depText ? `\n\n${depText}` : '') +
              `\n\n协作：用 task_board 更新你的任务状态（任务 id：${taskIds[i]}），遇到阻塞或需要主代理决策用 send_message 发给 main。`;
            const whitelist = def?.tools ? new Set(def.tools) : null;
            const tools = whitelist ? workerTools.filter((t) => whitelist.has(t.name)) : workerTools;
            const workerModelName = def?.model ?? workerModel;
            const onWorkerEvent = workerEvent(runOpts.events, opts.onSubagentEvent);
            // Agent View：登记编排 worker 线程（可钻取/追问/停止）
            const rec: SubagentRecord = {
              id,
              parentId: null,
              depth: 0,
              name: workerName,
              ...(def?.name ? { agent: def.name } : {}),
              model: workerModelName,
              ...(def?.reasoningEffort ? { effort: def.reasoningEffort } : {}),
              task: step.task,
              status: 'running',
              steps: 0,
              maxSteps: def?.maxSteps ?? runOpts.maxSubagentSteps ?? 10,
              startedAt: Date.now(),
              seq: null,
              transcript: [],
              items: [],
              dropped: 0,
            };
            const registry = registerWorker(runOpts, rec, {
              client: opts.client,
              model: workerModelName,
              tools,
              gate,
              hooks,
              maxSteps: def?.maxSteps ?? runOpts.maxSubagentSteps,
              permission: def?.permission,
              auditLog: runOpts.auditLog,
              requestApproval: runOpts.requestApproval,
              autoReview: runOpts.autoReview,
              team: runOpts.team,
              onEvent: onWorkerEvent,
            });
            try {
              const answer = await runSubagent(opts.client, workerModelName, prompt, {
                tools,
                gate,
                maxSteps: def?.maxSteps ?? runOpts.maxSubagentSteps,
                hooks,
                permission: def?.permission,
                auditLog: runOpts.auditLog,
                requestApproval: runOpts.requestApproval,
                summarize: formatToolCall,
                name: workerName,
                onEvent: onWorkerEvent,
                id,
                parentId: null,
                depth: 0,
                signal: rec.controller?.signal,
                model: workerModelName,
                ...(def?.reasoningEffort ? { effort: def.reasoningEffort } : {}),
                record: rec,
                registry,
                ...(runOpts.autoReview ? { autoReview: runOpts.autoReview } : {}),
                ...(runOpts.team ? { team: runOpts.team } : {}),
              });
              results[i] = answer;
              board.updateTask(taskIds[i], { status: 'completed', note: answer.slice(0, 120) });
            } catch (err) {
              results[i] = `（步骤失败：${err instanceof Error ? err.message : String(err)}）`;
              board.updateTask(taskIds[i], { status: 'failed', note: '执行失败' });
            }
          })
        );
        opts.log(`│  ├─ 批次完成（${((Date.now() - batchT0) / 1000).toFixed(1)}s）`);
      }
      opts.log('├─ 全部步骤完成');
      return combineAndReview(results.map((r, i) => `[#${i + 1} ${plan[i].title}]\n${r}`));
    }
    opts.log('├─ 计划解析失败，回退固定 pipeline');
  }

  opts.log(`╭─ 编排开始：${task.slice(0, 60)}${task.length > 60 ? '…' : ''}`);
  opts.log(`├─ fan-out：${jobs.length} 个 worker 并行（${agents ? '按定义子代理分工' : '按角度分工'}）`);
  await opts.tick?.();

  // fan-out：并行跑所有 worker（每个 = 一个隔离上下文子代理，共用安全闸）。
  // 定义子代理（--agents）走 per-agent 配置：模型 / 权限 / 工具白名单 / 技能预载 / 步数；
  // 通用 worker（按角度）用 editor 轻模型 + 默认配置。
  const started = Date.now();
  const results = await Promise.all(
    jobs.map(async (job, i) => {
      const id = nextSubagentId();
      opts.log(`│  ├─ worker ${i + 1}/${jobs.length}：${job.label} 开始`);
      await opts.tick?.();
      // 定义子代理：工具白名单 / 技能预载 / 权限 / 步数 / 模型
      const whitelist = job.def?.tools ? new Set(job.def.tools) : null;
      const tools = whitelist ? workerTools.filter((t) => whitelist.has(t.name)) : workerTools;
      let skillsText = '';
      if (job.def?.skills && job.def.skills.length > 0) {
        const { loadSkillContent } = await import('./skill.js');
        const parts: string[] = [];
        for (const s of job.def.skills) {
          const c = await loadSkillContent(s).catch(() => null);
          if (c) parts.push(`### ${s}\n${c}`);
        }
        if (parts.length > 0) skillsText = parts.join('\n\n');
      }
      const answer = await (async () => {
        const jobModel = job.def?.model ?? workerModel;
        const workerName = job.def?.name ?? `worker${i + 1}`;
        const onWorkerEvent = workerEvent(runOpts.events, opts.onSubagentEvent);
        // Agent View：登记编排 worker 线程（可钻取/追问/停止）
        const rec: SubagentRecord = {
          id,
          parentId: null,
          depth: 0,
          name: workerName,
          ...(job.def?.name ? { agent: job.def.name } : {}),
          model: jobModel,
          ...(job.def?.reasoningEffort ? { effort: job.def.reasoningEffort } : {}),
          task: job.prompt,
          status: 'running',
          steps: 0,
          maxSteps: job.def?.maxSteps ?? runOpts.maxSubagentSteps ?? 10,
          startedAt: Date.now(),
          seq: null,
          transcript: [],
          items: [],
          dropped: 0,
        };
        const registry = registerWorker(runOpts, rec, {
          client: opts.client,
          model: jobModel,
          tools,
          gate,
          hooks,
          maxSteps: job.def?.maxSteps ?? runOpts.maxSubagentSteps,
          permission: job.def?.permission,
          auditLog: runOpts.auditLog,
          requestApproval: runOpts.requestApproval,
          autoReview: runOpts.autoReview,
          team: runOpts.team,
          onEvent: onWorkerEvent,
        });
        return runSubagent(opts.client, jobModel, job.prompt, {
          tools,
          gate,
          maxSteps: job.def?.maxSteps ?? runOpts.maxSubagentSteps,
          hooks,
          permission: job.def?.permission,
          auditLog: runOpts.auditLog,
          requestApproval: runOpts.requestApproval,
          summarize: formatToolCall,
          skills: skillsText,
          name: workerName,
          onEvent: onWorkerEvent,
          id,
          parentId: null,
          depth: 0,
          signal: rec.controller?.signal,
          model: jobModel,
          ...(job.def?.reasoningEffort ? { effort: job.def.reasoningEffort } : {}),
          record: rec,
          registry,
          ...(runOpts.autoReview ? { autoReview: runOpts.autoReview } : {}),
          ...(runOpts.team ? { team: runOpts.team } : {}),
        });
      })();
      return `[${job.label}]\n${answer}`;
    })
  );
  opts.log(`├─ worker 全部完成（${((Date.now() - started) / 1000).toFixed(1)}s）`);
  return combineAndReview(results);
}

/**
 * /goal（别名 /loop）：**目标机制**——循环执行直至目标达成。
 * 流程：目标 →（缺省由「目标拆解器」LLM 自动推导验收标准，--accept 显式指定可跳过）
 * → 迭代 1..N（每轮 = 一个 worker 子代理，prompt 带目标 + 验收标准 + 上一轮结果与
 * 判定反馈）→「验收判定器」LLM 判定达标（回答含「满足」且未被「不」否定即停），
 * 不满足的理由反馈进下一轮；--max 调整迭代上限（默认 5 防失控）。
 *
 * 输出（对话流程式叙事，无树形框线，精简 ASCII 风格——无 emoji 前缀）：`目标` → `推导验收标准`
 * （流式）→ `最大迭代` → 每轮 `第 i/N 轮` + worker 卡片（onSubagentEvent）
 * + `验收判定（流式）` → 不满足 `↻ 未达标…` / 达成 `✓ 目标达成（第 i 轮）`。
 */
export async function runGoal(
  raw: string,
  opts: { client: OpenAI; model: string; runOpts: RunOptions } & PipelineCallbacks
): Promise<string> {
  const { task, accept, max } = parsePipelineArgs(raw);
  if (!task) throw new Error('用法：/goal <目标> [--accept <验收标准>] [--max N]（自动推导验收标准并循环执行直至达标）');
  const runOpts = opts.runOpts;
  const workerModel = runOpts.editorModel ?? opts.model;
  const workerTools = (runOpts.tools ?? []).filter((t) => t.name !== 'delegate');
  const gate = runOpts.safetyGate;
  if (!gate) throw new Error('安全闸未初始化（当前环境不可用）');
  const hooks = runOpts.hooks;
  const iterations = max ?? MAX_ITERATIONS;

  opts.log(`目标：${task.slice(0, 60)}${task.length > 60 ? '…' : ''}`);

  // 验收标准：--accept 显式指定，缺省由目标拆解器自动推导（不让用户手写判定条款）
  let acceptCriteria = accept;
  if (!acceptCriteria) {
    opts.log('推导验收标准…');
    await opts.tick?.();
    // 推导结果**流式**展示（sink 段：`验收标准` 前缀 + 拆解器输出逐字累积）
    const sink = opts.onStream?.();
    sink?.start('验收标准：');
    acceptCriteria = await completeText(
      opts.client,
      opts.model,
      GOAL_ACCEPT_SYSTEM,
      `目标：${task}`,
      300,
      (t) => sink?.chunk(t)
    );
    sink?.end();
    // 推导失败（请求错误等）：降级以目标本身为验收依据，不阻塞任务
    if (!acceptCriteria || acceptCriteria.startsWith('（请求失败')) {
      acceptCriteria = task;
      opts.log('验收标准推导失败，回退以目标本身为验收依据');
    }
  } else {
    opts.log(`验收标准：${acceptCriteria.slice(0, 80)}${acceptCriteria.length > 80 ? '…' : ''}`);
  }
  opts.log(`最大迭代：${iterations} 次`);
  await opts.tick?.();

  let lastResult = '';
  let lastFeedback = '';
  for (let i = 1; i <= iterations; i++) {
    opts.log(`第 ${i}/${iterations} 轮`);
    await opts.tick?.();
    // 每轮 prompt：目标 + 验收标准 + 上一轮结果 + 判定反馈（差距导向，不重复已完成工作）
    let prompt = `目标：${task}\n验收标准：${acceptCriteria}`;
    if (lastResult) prompt += `\n\n上一轮结果（第 ${i - 1} 轮）：\n${lastResult}`;
    if (lastFeedback) prompt += `\n\n上一轮验收判定：${lastFeedback}\n请针对判定指出的差距继续推进，不要重复已完成的工作。`;
    const id = nextSubagentId();
    const onWorkerEvent = workerEvent(runOpts.events, opts.onSubagentEvent);
    // Agent View：登记 goal worker 线程（可钻取/追问/停止）
    const rec: SubagentRecord = {
      id,
      parentId: null,
      depth: 0,
      name: 'goal-worker',
      model: workerModel,
      ...(runOpts.reasoningEffort ? { effort: runOpts.reasoningEffort } : {}),
      task: prompt,
      status: 'running',
      steps: 0,
      maxSteps: runOpts.maxSubagentSteps ?? 10,
      startedAt: Date.now(),
      seq: null,
      transcript: [],
      items: [],
      dropped: 0,
    };
    const registry = registerWorker(runOpts, rec, {
      client: opts.client,
      model: workerModel,
      tools: workerTools,
      gate,
      hooks,
      maxSteps: runOpts.maxSubagentSteps,
      auditLog: runOpts.auditLog,
      requestApproval: runOpts.requestApproval,
      autoReview: runOpts.autoReview,
      team: runOpts.team,
      onEvent: onWorkerEvent,
    });
    const answer = await runSubagent(opts.client, workerModel, prompt, {
      tools: workerTools,
      gate,
      maxSteps: runOpts.maxSubagentSteps,
      hooks,
      auditLog: runOpts.auditLog,
      requestApproval: runOpts.requestApproval,
      summarize: formatToolCall,
      name: 'goal-worker',
      onEvent: onWorkerEvent,
      id,
      parentId: null,
      depth: 0,
      signal: rec.controller?.signal,
      model: workerModel,
      ...(runOpts.reasoningEffort ? { effort: runOpts.reasoningEffort } : {}),
      record: rec,
      registry,
      ...(runOpts.autoReview ? { autoReview: runOpts.autoReview } : {}),
    });
    lastResult = answer;
    // 验收判定：LLM 检查是否达标；结果**流式**展示（判定行直接以正文出现，无需 ✗/✓ 前缀——
    // 「满足/不满足」是正文首词）；不满足的理由存进 lastFeedback 驱动下一轮
    const sink = opts.onStream?.();
    sink?.start(`验收判定（第 ${i} 轮）：`);
    const verdict = await completeText(
      opts.client,
      opts.model,
      GOAL_SYSTEM,
      `验收标准：${acceptCriteria}\n\n结果：\n${answer}`,
      200,
      (t) => sink?.chunk(t)
    );
    sink?.end();
    // 「不满足」含「满足」子串——精确判「满足」且未被「不」否定
    const met = verdict.includes('满足') && !verdict.includes('不满足');
    lastFeedback = `${met ? '满足' : '不满足'}（${verdict.replace(/\n/g, ' ').slice(0, 120)}）`;
    await opts.tick?.();
    if (met) {
      opts.log(`✓ 目标达成（第 ${i} 轮）`);
      return `${answer}\n\n[目标达成：第 ${i} 轮]`;
    }
    opts.log('↻ 未达标，下一轮按判定反馈继续推进');
  }
  return `${lastResult}\n\n[达到迭代上限 ${iterations} 次，未达成]`;
}
