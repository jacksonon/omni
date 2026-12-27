import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAutomationToolGate, normalizeAutomationPermissionTier } from './automation.js';
import type { Tool } from '../tools/types.js';

const tool = (name: string, extra: Partial<Tool> = {}): Tool => ({
  name,
  description: '',
  parameters: {},
  execute: async () => '',
  ...extra,
});

test('safety/automation：默认 safe 档位归一化 + run_command 摘要 + 审计落盘（XDG 临时目录）', async () => {
  assert.equal(normalizeAutomationPermissionTier(undefined), 'safe');
  assert.equal(normalizeAutomationPermissionTier('read'), 'read');
  assert.equal(normalizeAutomationPermissionTier('bogus'), 'safe');
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'omni-audit-'));
  const prev = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = tmp;
  try {
    const gate = createAutomationToolGate(() => ({ permission: 'full', auditLog: true }));
    const verdict = await gate(tool('run_command'), { command: 'echo audit-ok' });
    assert.deepEqual(verdict, { allow: true });
    const auditFile = path.join(tmp, 'omni', 'audit.log');
    let text = '';
    for (let i = 0; i < 40; i++) {
      try {
        text = readFileSync(auditFile, 'utf8');
        if (text.includes('run_command')) break;
      } catch { /* not yet */ }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(text.includes('allow\ttool=run_command'), text);
    assert.ok(text.includes('summary="$ echo audit-ok"'), text);
  } finally {
    if (prev === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prev;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('safety/automation：无人值守默认拒绝需审批调用；自定义 requestApproval 可放行或拒绝并带 feedback', async () => {
  const cfg = () => ({ permission: 'safe' as const, auditLog: false, dangerousPatterns: ['blocked-cmd'] });
  const run = tool('run_command');
  const deniedDefault = await createAutomationToolGate(cfg)(run, { command: 'echo blocked-cmd' });
  assert.equal(deniedDefault.allow, false);
  assert.ok(String(deniedDefault.reason).includes('无人值守'));
  const deniedCustom = await createAutomationToolGate(cfg, {
    requestApproval: () => ({ allow: false, feedback: 'please use safer command' }),
  })(run, { command: 'echo blocked-cmd' });
  assert.equal(deniedCustom.allow, false);
  assert.ok(String(deniedCustom.reason).includes('please use safer command'));
  const approved = await createAutomationToolGate(cfg, { requestApproval: () => ({ allow: true }) })(run, { command: 'echo blocked-cmd' });
  assert.deepEqual(approved, { allow: true });
  // read 档位硬拒绝网络/命令写操作工具
  const fetchPseudo = tool('web_fetch', { approvalMode: 'auto' });
  const readVerdict = await createAutomationToolGate(() => ({ permission: 'read', auditLog: false }))(fetchPseudo, {});
  assert.equal(readVerdict.allow, false);
  assert.ok(String(readVerdict.reason).includes('只读'));
});
