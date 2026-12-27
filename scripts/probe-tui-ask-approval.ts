/**
 * TUI 多问题提问（OpenCode question / Codex request_user_input 对等）与多决策审批
 * （once / remember-for-session / reject+feedback）渲染与按键探针。
 */
import assert from 'node:assert/strict';
import { createTuiState, type TuiState } from '../src/tui/state.js';
import { TuiOutput } from '../src/tui/output.js';
import { createTestRenderer } from '@opentui/core/testing';
import { mountTree, repaintTree, onAskKeyPress, onApprovalKeyPress, type TuiKey } from '../src/tui/render.js';
import { approvalPanelRows } from '../src/tui/rows.js';
import { approvalAllowed, approvalFeedback, approvalRememberSession } from '../src/safety/index.js';

const key = (name: string, sequence = ''): TuiKey =>
  ({ name, sequence, preventDefault() {} }) as unknown as TuiKey;
const noop = () => {};

const state = createTuiState();
const out = new TuiOutput(state, { showThinking: true }, { paint: async () => {} } as never);
const test = await createTestRenderer({ width: 88, height: 32 });
const tree = mountTree(test.renderer, state, { withInput: true });
const frame = async () => { repaintTree(test.renderer, tree, state, { withInput: true }); await test.renderOnce(); return test.captureCharFrame(); };

// 1) 多问题：OpenCode questions 数组 → TUI 面板（进度/header/描述/多选）→ 逐题作答 + 之前/下一题保留草稿
const questions = [
  {
    question: '选择执行环境', header: '环境',
    options: [{ label: '本地', description: '本机运行' }, { label: '远程', description: '远端运行' }],
    multiple: false,
  },
  {
    question: '选择启用的检查', header: '检查',
    options: [{ label: '测试' }, { label: '类型检查' }, { label: 'Lint' }],
    multiple: true,
  },
];
const askPromise = out.askQuestions(questions);
assert.ok(state.ask, 'ask 面板应打开');
assert.equal(state.ask!.questions?.length, 2);
assert.equal(state.ask!.index, 0);
assert.equal(state.ask!.question, '选择执行环境');
assert.equal(state.ask!.header, '环境');
assert.deepEqual(state.ask!.optionDescriptions, ['本机运行', '远端运行']);
assert.equal(state.ask!.batch, true);

let rowsText = await frame();
assert.ok(rowsText.includes('[1/2 · 环境] 选择执行环境'), '应显示 1/2 进度与 header');
assert.ok(rowsText.includes('本地 — 本机运行'), '应显示选项描述');
assert.ok(rowsText.includes('下一题（Enter）'), '非最后一题确认行显示下一题');

// 第一题：选中「远程」→ Enter 进入第二题
onAskKeyPress(key('down'), state, tree, noop);
onAskKeyPress(key('space'), state, tree, noop);
assert.deepEqual([...state.ask!.selected], [1]);
onAskKeyPress(key('return'), state, tree, noop);
assert.equal(state.ask!.index, 1);
assert.equal(state.ask!.question, '选择启用的检查');
assert.equal(state.ask!.multiple, true);
assert.deepEqual(state.ask!.answers, [['远程'], []]);
rowsText = await frame();
assert.ok(rowsText.includes('[2/2 · 检查] 选择启用的检查'));
assert.ok(rowsText.includes('确认（Enter）'));

// 第二题多选「测试」「Lint」→ ← 回上一题保留「远程」→ → 回第二题保留多选草稿
onAskKeyPress(key('space'), state, tree, noop);
onAskKeyPress(key('down'), state, tree, noop);
onAskKeyPress(key('down'), state, tree, noop);
onAskKeyPress(key('space'), state, tree, noop);
assert.deepEqual([...state.ask!.selected].sort(), [0, 2]);
onAskKeyPress(key('left'), state, tree, noop);
assert.equal(state.ask!.index, 0);
assert.deepEqual([...state.ask!.selected], [1]);
onAskKeyPress(key('right'), state, tree, noop);
assert.equal(state.ask!.index, 1);
assert.deepEqual([...state.ask!.selected].sort(), [0, 2]);

onAskKeyPress(key('return'), state, tree, noop);
const askResult = await askPromise;
assert.ok(askResult);
assert.deepEqual(askResult!.answers, [['远程'], ['测试', 'Lint']]);
assert.deepEqual(askResult!.choices, ['远程', '测试', 'Lint']);
assert.equal(askResult!.choice, '远程、测试、Lint');
assert.equal(state.ask, null);

// 2) 多决策审批：a = 本会话记住；同一工具+摘要第二次自动放行不再弹卡
const req = { tool: 'run_command', summary: '$ echo mock-ok', reason: '需要确认' };
const p1 = out.requestApproval(req);
assert.ok(state.approval);
rowsText = await frame();
assert.ok(rowsText.includes('[y] 批准'));
assert.ok(rowsText.includes('[a] 本会话记住') || rowsText.includes('本会话记住'));
assert.ok(rowsText.includes('[d] 拒绝并说明') || rowsText.includes('拒绝并说明'));
onApprovalKeyPress(key('a', 'a'), state, noop);
const r1 = await p1;
assert.equal(approvalAllowed(r1), true);
assert.equal(approvalRememberSession(r1), true);
assert.equal(state.approval, null);

const p2 = out.requestApproval(req);
assert.equal(state.approval === null, true, '已记住审批不应再次弹卡');
const r2 = await p2;
assert.equal(approvalAllowed(r2), true);

// 3) d = 拒绝并说明：卡片内独立输入缓冲；Esc 返回审批卡；Enter 提交 feedback
const p3 = out.requestApproval({ tool: 'run_command', summary: '$ rm -rf tmp', reason: '危险操作' });
onApprovalKeyPress(key('d', 'd'), state, noop);
assert.equal(state.approval!.feedbackMode, true);
rowsText = await frame();
assert.ok(rowsText.includes('拒绝说明：'));
assert.ok(rowsText.includes('提交拒绝说明'));
for (const ch of '改用 mv 到临时') onApprovalKeyPress(key('', ch), state, noop);
assert.equal(state.approval!.feedback, '改用 mv 到临时');
onApprovalKeyPress(key('backspace'), state, noop);
assert.equal(state.approval!.feedback, '改用 mv 到临');
onApprovalKeyPress(key('return'), state, noop);
const r3 = await p3;
assert.equal(approvalAllowed(r3), false);
assert.equal(approvalFeedback(r3), '改用 mv 到临');
assert.equal(state.approval, null);

// Esc 在反馈模式仅返回审批卡（不拒绝、不取消运行）
let p4Settled = false;
const p4 = out.requestApproval({ tool: 'run_command', summary: '$ rm -rf other', reason: '危险操作' });
void p4.then(() => { p4Settled = true; });
onApprovalKeyPress(key('d', 'd'), state, noop);
onApprovalKeyPress(key('escape', ''), state, noop);
assert.equal(state.approvalKeyJustConsumed, true);
assert.ok(state.approval && state.approval.feedbackMode === false);
await new Promise((r) => setTimeout(r, 10));
assert.equal(p4Settled, false);
onApprovalKeyPress(key('n', 'n'), state, noop);
assert.equal(await p4, false);

// 英文审批提示保留 [y] Approve 且含多决策提示
const enRows = approvalPanelRows({ tool: 'run_command', summary: 's', reason: 'r' }, 64, 'en');
assert.ok(enRows.some((r) => r.text.includes('[y] Approve')));
assert.ok(enRows.some((r) => r.text.includes('[a] Remember session')));
assert.ok(enRows.some((r) => r.text.includes('[d] Reject')));

void (out as unknown as { clearSessionApprovals?: () => void }).clearSessionApprovals?.();
test.renderer.destroy();
console.log('TUI ask/approval: multi-question panel (1/2 progress/header/descriptions/back-forward drafts/answers matrix), approval remember session auto-allow, reject-with-feedback panel passed');
