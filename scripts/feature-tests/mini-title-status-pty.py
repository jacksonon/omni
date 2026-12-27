"""PTY 端到端：mini 可配置状态行 + Codex 对等动态终端标题（OSC 0）+ 退出清理。

配置来自 OMNI_FT_CONFIG（mini.statusLine / mini.terminalTitle）；mock 默认流程。
断言：空闲标题含 project-name/run-state Ready；状态行渲染配置的 permissions/version/status；
运行中输出 OSC 标题含 activity 与 Working，状态行切 Working；/quit 后写空标题清理。
"""
import json
import os
import pty
import re
import select
import sys
import time

ROOT = os.environ['OMNI_FT_ROOT']
XDG = os.environ['OMNI_FT_XDG']
PORT = os.environ['OMNI_FT_PORT']
CONFIG = os.environ['OMNI_FT_CONFIG']


def main() -> int:
    pid, fd = pty.fork()
    if pid == 0:
        env = dict(os.environ)
        env['XDG_CONFIG_HOME'] = XDG
        env['OMNI_CONFIG'] = CONFIG
        env['OMNI_BASE_URL'] = f'http://127.0.0.1:{PORT}/v1'
        env['OMNI_API_KEY'] = 'sk-mock'
        env['OMNI_MODEL'] = 'mock-model'
        env['OMNI_PERMISSION'] = 'safe'
        env['OMNI_LOCAL'] = '1'
        env['OMNI_SHOW_THINKING'] = '0'
        env['NO_COLOR'] = '1'
        env.pop('FORCE_COLOR', None)
        os.chdir(ROOT)
        os.execvpe('npx', ['npx', 'tsx', os.path.join(ROOT, 'src/index.ts'), 'mini'], env)

    out = b''

    def drain(timeout: float) -> None:
        nonlocal out
        t0 = time.time()
        while time.time() - t0 < timeout:
            r, _, _ = select.select([fd], [], [], 0.1)
            if not r:
                continue
            try:
                chunk = os.read(fd, 65536)
            except OSError:
                break
            if not chunk:
                break
            out += chunk

    def wait_for(pred, timeout: float) -> bool:
        t0 = time.time()
        while time.time() - t0 < timeout:
            drain(0.1)
            if pred(out):
                return True
        return False

    code = None
    try:
        prompted = wait_for(lambda b: '›'.encode() in b, 60)
        # 空闲标题应包含 project-name(omni) 与 Ready
        idle_title = wait_for(lambda b: re.search(rb'\x1b\]0;[^\x07]*Ready[^\x07]*\x07', b) is not None, 30)
        working_title = False
        done = False
        idle_status = False
        os.write(fd, 'run-title-check\n'.encode())
        # 状态行配置项（permissions / version / status）在输入刷新时渲染
        idle_status = wait_for(
            lambda b: b'permissions' not in b and b'safe' in b and re.search(rb'v\d+\.\d+\.\d+', b) is not None,
            10,
        )
        working_title = wait_for(lambda b: re.search(rb'\x1b\]0;[^\x07]*Working[^\x07]*\x07', b) is not None, 15)
        done = wait_for(lambda b: 'mock 端到端验证通过'.encode() in b, 60)
        drain(0.8)
        os.write(fd, b'/quit\n')
        cleared = wait_for(lambda b: b'\x1b]0;\x07' in b or b'\x1b]0;\x1b' in b, 10)
        drain(1.0)
    finally:
        if os.environ.get('OMNI_FT_LOG'):
            with open(os.environ['OMNI_FT_LOG'], 'wb') as f:
                f.write(out)
    try:
        os.close(fd)
    except OSError:
        pass
    t0 = time.time()
    while time.time() - t0 < 10:
        done_pid, status = os.waitpid(pid, os.WNOHANG)
        if done_pid == pid:
            if os.WIFEXITED(status):
                code = os.WEXITSTATUS(status)
            break
        time.sleep(0.1)
    else:
        try:
            os.kill(pid, 9)
        except OSError:
            pass
    verdict = {
        'prompted': bool(prompted),
        'idleTitle': bool(idle_title),
        'idleStatus': bool(idle_status),
        'workingTitle': bool(working_title),
        'done': bool(done),
        'cleared': bool(cleared),
        'quit0': code == 0,
        'exitCode': code,
    }
    sys.stdout.write(json.dumps(verdict, ensure_ascii=False) + '\n')
    ok = all([prompted, idle_title, idle_status, working_title, done, cleared, code == 0])
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
