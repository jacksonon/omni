"""PTY 端到端：mini 自定义命令（OpenCode ConfigCommand / Codex reusable prompts 对等）。

验证三类来源在真终端中可用：
1. 配置 commands：`/greet 世界` → 模板 GREET $ARGUMENTS 展开为 GREET 世界 发送模型（mock echoUser 回显 ECHO:GREET 世界）
2. 项目 Markdown `.omni/commands/shell.md`：`` !`printf PTY-SHELL-OK` `` 模板 shell 插值 → prompt PTY-SHELL-OK → ECHO:PTY-SHELL-OK
3. 可执行插件 handler：`/pout 123` → 直接输出 PLUGIN-OUT:123（不调用模型）
并断言无「未知命令」、干净退出。
"""
import json
import os
import pty
import select
import sys
import time

ROOT = os.environ['OMNI_FT_ROOT']
XDG = os.environ['OMNI_FT_XDG']
PORT = os.environ['OMNI_FT_PORT']
LOG = os.environ['OMNI_FT_LOG']
CWD = os.environ.get('OMNI_FT_CWD', ROOT)
CONFIG = os.environ.get('OMNI_FT_CONFIG', '')


def main() -> int:
    pid, fd = pty.fork()
    if pid == 0:
        env = dict(os.environ)
        env['XDG_CONFIG_HOME'] = XDG
        env['OMNI_BASE_URL'] = f'http://127.0.0.1:{PORT}/v1'
        env['OMNI_API_KEY'] = 'sk-mock'
        env['OMNI_MODEL'] = 'mock-model'
        env['OMNI_PERMISSION'] = 'full'
        env['OMNI_SHOW_THINKING'] = '0'
        env['OMNI_LOCAL'] = '1'
        if CONFIG:
            env['OMNI_CONFIG'] = CONFIG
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
    prompted = greet_sent = greet_echo = shell_sent = shell_echo = plugin_sent = plugin_out = done = False
    try:
        prompted = wait_for('›'.encode(), 60)
        if prompted:
            os.write(fd, '/greet 世界\r'.encode())
            greet_sent = True
            greet_echo = wait_for(b'ECHO:GREET', 40) and wait_for('世界'.encode(), 5)
        if greet_echo:
            os.write(fd, b'/shell\r')
            shell_sent = True
            shell_echo = wait_for(b'ECHO:PTY-SHELL-OK', 40)
        if shell_echo:
            os.write(fd, b'/pout 123\r')
            plugin_sent = True
            plugin_out = wait_for(b'PLUGIN-OUT:123', 15)
        done = greet_echo and shell_echo and plugin_out
        drain(0.6)
        try:
            os.write(fd, b'/quit\r')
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
    verdict = {
        'prompted': bool(prompted),
        'greetSent': bool(greet_sent),
        'greetEcho': bool(greet_echo),
        'shellSent': bool(shell_sent),
        'shellEcho': bool(shell_echo),
        'pluginSent': bool(plugin_sent),
        'pluginOut': bool(plugin_out),
        'done': bool(done),
        'noUnknown': '未知命令' not in text,
        'quit0': code == 0,
        'exitCode': code,
    }
    sys.stdout.write(json.dumps(verdict, ensure_ascii=False) + '\n')
    ok = all([prompted, greet_sent, greet_echo, shell_sent, shell_echo, plugin_sent, plugin_out, done, verdict['noUnknown'], code == 0])
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
