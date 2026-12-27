import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_REQUIRED_PREFIX,
  DEFAULT_MINI_TERMINAL_TITLE_ITEMS,
  MINI_TERMINAL_SPINNER_FRAMES,
  buildMiniTerminalTitle,
  miniTerminalTitleValue,
  normalizeMiniTerminalTitleItems,
} from './mini-terminal.js';
import { MiniComposerStatus, MINI_STATUS_ITEMS, miniComposerStatus, miniStatusSegments } from './mini-composer.js';
import { MiniOutput } from '../output/mini.js';

const data = {
  cwd: '/Users/os/work/omni',
  projectName: 'omni',
  gitBranch: 'main',
  threadName: 'Fix bug',
  sessionId: 'sess-123',
  model: 'gpt-6-luna',
  reasoning: 'high',
  contextLimit: 128000,
  contextUsed: 45000,
  version: '0.9.11',
  inputTokens: 12000,
  outputTokens: 3000,
  estimatedThreadCost: 0.0123,
  permission: 'safe',
  taskProgress: 'Tasks 2/5',
};

test('Codex 终端标题默认项：activity / thread-name / project-name，activity 两侧单空格、其余 | 分隔', () => {
  assert.deepEqual(DEFAULT_MINI_TERMINAL_TITLE_ITEMS, ['activity', 'thread-name', 'project-name']);
  assert.equal(buildMiniTerminalTitle(undefined, { ...data, state: 'idle' }), 'Fix bug | omni');
  const running = buildMiniTerminalTitle(undefined, { ...data, state: 'running', activityFrame: 0 });
  assert.equal(running, `${MINI_TERMINAL_SPINNER_FRAMES[0]} Fix bug | omni`);
  // 顺序换成 project / activity / run-state（Codex 文档样例形态：my-project <activity> Working）
  assert.equal(buildMiniTerminalTitle(['project-name', 'activity', 'run-state'], { ...data, state: 'running', activityFrame: 3 }), `omni ${MINI_TERMINAL_SPINNER_FRAMES[3]} Working`);
  assert.equal(buildMiniTerminalTitle(['project-name', 'activity', 'run-state'], { ...data, state: 'idle' }), 'omni | Ready');
});

test('Codex 终端标题：等待审批/回答使用 [ ! ] Action Required 前缀；别名/去重/空数组清空', () => {
  const action = buildMiniTerminalTitle(undefined, {
    ...data, state: 'action',
  });
  assert.equal(action, `${ACTION_REQUIRED_PREFIX} | Fix bug | omni`);
  assert.equal(buildMiniTerminalTitle(['project-name', 'status'], { ...data, state: 'action' }), 'omni | Action Required');
  assert.deepEqual(normalizeMiniTerminalTitleItems(['project', 'spinner', 'thread', 'session-id', 'status', 'model-name', 'project-name', 3]), [
    'project-name', 'activity', 'thread-title', 'thread-id', 'run-state', 'model',
  ]);
  assert.equal(buildMiniTerminalTitle([], data), '');
  assert.equal(buildMiniTerminalTitle(['unknown-item'], data), '');
  // Thread title 回退：threadTitle > threadName > sessionId
  assert.equal(buildMiniTerminalTitle(['thread-title'], { ...data, threadTitle: 'Rename' }), 'Rename');
  assert.equal(buildMiniTerminalTitle(['thread-title'], { ...data, threadName: '' }), 'sess-123');
  assert.equal(buildMiniTerminalTitle(['thread-name'], { ...data, threadName: '' }), '');
});

test('Codex 终端标题项取值：模型/上下文/token/成本/Git/权限/版本/任务进度', () => {
  const value = (id: string) => miniTerminalTitleValue(id, data);
  assert.equal(value('app-name'), 'Omni');
  assert.equal(value('current-dir'), '/Users/os/work/omni');
  assert.equal(value('git-branch'), 'main');
  assert.equal(value('model'), 'gpt-6-luna');
  assert.equal(value('model-with-reasoning'), 'gpt-6-luna high');
  assert.equal(value('reasoning'), 'high');
  assert.equal(value('context-window-size'), '128k window');
  assert.equal(value('context-remaining'), 'Context 65% left');
  assert.equal(value('context-used'), 'Context 35% used');
  assert.equal(value('used-tokens'), '15K tokens');
  assert.equal(value('total-input-tokens'), 'In 12K');
  assert.equal(value('total-output-tokens'), 'Out 3K');
  assert.equal(value('estimated-thread-cost'), '$0.0123');
  assert.equal(value('version'), 'v0.9.11');
  assert.equal(value('permissions'), 'safe');
  assert.equal(value('task-progress'), 'Tasks 2/5');
  assert.equal(value('thread-id'), 'sess-123');
  assert.equal(value('unknown'), null);
  assert.equal(miniTerminalTitleValue('used-tokens', { ...data, inputTokens: 0, outputTokens: 0 }), null);
  assert.equal(miniTerminalTitleValue('context-remaining', { ...data, contextLimit: undefined }), null);
});

test('MiniOutput 终态标题 provider：运行/空闲切换、false 禁用、clear 清空', () => {
  const out = new MiniOutput({ showThinking: false, stream: true });
  const base = { ...data, state: 'idle' as const };
  out.setTerminalTitleProvider(() => ({ data: { ...base, threadName: 'Fix bug' } }));
  assert.equal(out.terminalTitle, 'Fix bug | omni');
  (out as unknown as { titleState: 'running' | 'idle' }).titleState = 'running';
  out.setTerminalTitleProvider(() => ({ data: { ...base, threadName: 'Fix bug' } }));
  assert.ok(MINI_TERMINAL_SPINNER_FRAMES.includes((out.terminalTitle ?? '')[0] ?? ''), String(out.terminalTitle));
  assert.ok((out.terminalTitle ?? '').endsWith(' Fix bug | omni'), String(out.terminalTitle));
  out.setTerminalTitleProvider(() => ({ items: false, data: base }));
  assert.equal(out.terminalTitle, null);
  out.setTerminalTitleProvider(() => ({ items: ['project-name'], data: base }));
  assert.equal(out.terminalTitle, 'omni');
  out.clearTerminalTitle();
  assert.equal(out.terminalTitle, null);
});

test('mini 状态行配置项：Codex 命名、默认等价原布局、自定义顺序/空数组/窄屏保首尾', () => {
  assert.ok(MINI_STATUS_ITEMS.some((i) => i.id === 'model-with-reasoning'));
  assert.ok(MINI_STATUS_ITEMS.some((i) => i.id === 'context-remaining'));
  assert.ok(MINI_STATUS_ITEMS.some((i) => i.id === 'estimated-thread-cost'));
  const status: MiniComposerStatus = {
    model: 'model-a', effort: 'high', contextLimit: 128000, contextUsed: 45000, estimated: false,
    running: false, plan: true, cwd: '/work/omni', gitBranch: 'main', permission: 'safe', version: '0.9.11',
    inputTokens: 12000, outputTokens: 3000, costUsd: 0.0123, sessionId: 's-1', taskProgress: 'Tasks 2/5',
  };
  // 缺省保持原文案与顺序
  const plain = miniComposerStatus(status, 120);
  assert.ok(plain.includes('model-a high · 128k window · Context 65% left · Plan · Ready'), plain);
  const segs = miniStatusSegments({ ...status, statusLineItems: ['current-dir', 'git-branch', 'permissions', 'status'] });
  assert.deepEqual(segs.map((s) => s.text), ['/work/omni', 'main', 'safe', 'Ready']);
  assert.deepEqual(segs.map((s) => s.kind), ['muted', 'muted', 'muted', 'ready']);
  const detailed = miniComposerStatus({
    ...status,
    running: true,
    statusLineItems: ['total-input-tokens', 'total-output-tokens', 'used-tokens', 'estimated-thread-cost', 'version', 'task-progress', 'status'],
  }, 160);
  assert.ok(detailed.includes('In 12k') && detailed.includes('Out 3k') && detailed.includes('15k tokens') && detailed.includes('$0.0123') && detailed.includes('v0.9.11') && detailed.includes('Tasks 2/5') && detailed.includes('Working'), detailed);
  assert.equal(miniComposerStatus({ ...status, statusLineItems: [] }, 80), '');
  // 窄屏：保留首段并使用 ~ 估算 / 低剩余告警
  const warn = miniStatusSegments({ ...status, contextUsed: 120000, estimated: true, statusLineItems: ['context-window-size', 'context-remaining'] });
  assert.equal(warn[1]?.kind, 'danger');
  assert.ok(warn[1]?.text.includes('~6% left'), warn[1]?.text);
  const narrow = miniComposerStatus({ ...status, statusLineItems: ['current-dir', 'git-branch', 'permissions', 'task-progress', 'status'] }, 24);
  assert.ok(narrow.includes('…') || narrow.includes('/work'), narrow);
  assert.ok(narrow.includes('Ready') || narrow.includes('…'), narrow);
});
