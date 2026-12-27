"""PTY 端到端：mini 审批「拒绝并说明…」反馈回到模型（Codex 拒绝并给纠正说明对等）。

mock MOCK_DANGEROUS=1 首轮发 `git push origin main`（safe 档位触发审批）。
流程：等 › → 发任务 → 等审批菜单 → ↓ 选「拒绝并说明…」Enter → 输入反馈 Enter →
断言工具结果包含「已拦截：用户拒绝了该操作，并说明：…」且本轮正常收尾、干净退出。
"""
import os
import pty
import select
import sys
import time
import json

ROOT = os.environ['OMNI_FT_ROOT']
XDG = os.environ['OMNI_FT_XDG']
PORT = os.environ['OMNI_FT_PORT']
LOG = os.environ['OMNI_FT_LOG']
CWD = os.environ.get('OMNI_FT_CWD', ROOT)
FEEDBACK = '不要推送，先运行测试'


def main() -> int:
    pid, fd = pty.fork()
    if pid == 0:
        env = dict(os.environ)
        env['XDG_CONFIG_HOME'] = XDG
        env['OMNI_BASE_URL'] = f'http://127.0.0.1:{PORT}/v1'
        env['OMNI_API_KEY'] = 'sk-mock'
        env['OMNI_MODEL'] = 'mock-model'
        env['OMNI_PERMISSION'] = 'safe'
        env['OMNI_SHOW_THINKING'] = '0'
        os.chdir(CWD)
        os.execvpe('npx', ['npx', 'tsx', os.path.join(ROOT, 'src/index.ts'), 'mini'], env)

    out = b''

    def drain(timeout: float) -> None:
        nonlocal out
        t0 = time.time()
        while time.time() - t0 < timeout:
            r, _, _ = select.select([fd], [], [], 0.2)
            if not r:
                continue
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            out += chunk

    def wait_for(marker: bytes, timeout: float) -> bool:
        t0 = time.time()
        while time.time() - t0 < timeout:
            drain(0.2)
            if marker in out:
                return True
        return False

    code = None
    prompted = asked = menu_choice = feedback_prompt = feedback_entered = done = False
    try:
        prompted = wait_for('›'.encode(), 60)
        os.write(fd, 'do the dangerous task\n'.encode())
        time.sleep(0.2)
        asked = wait_for('操作审批'.encode(), 40)
        if asked:
            os.write(fd, b'\x1b[B\r')  # 默认选中「拒绝」→ ↓ 到「拒绝并说明…」→ Enter
            feedback_prompt = wait_for('告诉 Omni 应该怎么做'.encode(), 10)
            if feedback_prompt:
                os.write(fd, (FEEDBACK + '\r').encode())
                feedback_entered = True
        done = wait_for('mock 端到端验证通过'.encode(), 30) if feedback_entered else False
        # 给 UI 一点时间输出工具结果（折叠卡片首行 / 拒绝说明行）
        drain(1.5)
        try:
            os.write(fd, b'/quit\n')
        except OSError:
            pass
        drain(3)
    finally:
        with open(LOG, 'wb') as f:
            f.write(out)
    try:
        os.close(fd)
    except OSError:
        pass
    t0 = time.time()
    while time.time() - t0 < 15:
        done_pid, status = os.waitpid(pid, os.WNOHANG)
        if done_pid == pid:
            if os.WIFEXITED(status):
                code = os.WEXITSTATUS(status)
            break
        time.sleep(0.2)
    else:
        try:
            os.kill(pid, 9)
        except OSError:
            pass
    text = out.decode('utf-8', errors='replace')
    feedback_in_result = ('已拦截' in text and FEEDBACK in text)
    verdict = {
        'prompted': bool(prompted),
        'approvalAsked': bool(asked),
        'menuChoice': bool(feedback_prompt),
        'feedbackEntered': bool(feedback_entered),
        'done': bool(done),
        'feedbackInResult': bool(feedback_in_result),
        'quit0': code == 0,
        'exitCode': code,
    }
    sys.stdout.write(json.dumps(verdict, ensure_ascii=False) + '\n')
    ok = all([prompted, asked, feedback_prompt, feedback_entered, done, feedback_in_result, code == 0])
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
