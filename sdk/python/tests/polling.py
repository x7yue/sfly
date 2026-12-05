"""测试里等一个条件成立的共享写法（CODING_STANDARDS.md「测试」，#432）。

SDK 和 sfly-std 的测试都用它，不各写一份。

固定 sleep 再断言在慢机器上会偶发失败，在快机器上白等；这里每隔一小段时间看一次条件，成立就返回，
到了 `timeout` 还不成立就失败。`timeout` 只是上限，不是期望的耗时。
测试里的 `time.sleep` 被 ruff 拦着（TID251），这里是放行的那一处。

等子进程退出用 `communicate_or_dump`：超时不只报「超时了」，还带上它卡在哪一行（#759）。
"""

from __future__ import annotations

import contextlib
import os
import signal
import subprocess
import time
from collections.abc import Callable

INTERVAL = 0.01


def wait_for(check: Callable[[], object], timeout: float = 10.0, *, what: str = "条件成立") -> None:
    """每隔 INTERVAL 秒调一次 `check`，返回真值就结束；
    `timeout` 秒后还没有就以 AssertionError 失败，写明在等什么。"""
    deadline = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < deadline, f"等了 {timeout} 秒，还没等到{what}"
        time.sleep(INTERVAL)  # noqa: TID251 等待辅助本身要隔一段时间再看


def children_of(pid: int) -> list[str]:
    """`pid` 的直接子进程，每个一行（进程号、状态、已运行时间、命令行）；没有 `ps` 就是空的。"""
    try:
        ps = subprocess.run(
            ["ps", "-A", "-o", "pid=,ppid=,stat=,etime=,args="], capture_output=True, text=True
        )
    except OSError:
        return []
    rows = [line.split(None, 4) for line in ps.stdout.splitlines()]
    return [" ".join(row) for row in rows if len(row) == 5 and row[1] == str(pid)]


def communicate_or_dump(proc: subprocess.Popen[str], timeout: float = 10.0) -> tuple[str, str]:
    """等 `proc` 退出，返回 `(stdout, stderr)`；`timeout` 秒内没退出就以 AssertionError 失败。

    失败信息里写着它这时的子进程和 Python 调用栈：先记下子进程，再发 SIGABRT，以
    `-X faulthandler` 启动的 Python 进程会把各线程的调用栈打到 stderr 再退出；最后把记下的
    子进程杀掉，不留在后面。进程不是这样启动的，就只有子进程那一段。"""
    try:
        return proc.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        children = children_of(proc.pid)
        proc.send_signal(signal.SIGABRT)
        for line in children:
            with contextlib.suppress(ProcessLookupError):
                os.kill(int(line.split()[0]), signal.SIGKILL)
        try:
            _, stderr = proc.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            _, stderr = proc.communicate()
    listing = "\n".join(children) or "（没有）"
    raise AssertionError(
        f"等了 {timeout} 秒，进程 {proc.pid} 还没退出\n子进程：\n{listing}\n它的 stderr：\n{stderr}"
    )
