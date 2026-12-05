"""polling.py 里等子进程退出的 `communicate_or_dump`（#759）：超时的失败信息要写出它卡在哪。"""

from __future__ import annotations

import subprocess
import sys
import textwrap

import pytest
from polling import communicate_or_dump, wait_for

#: 写出一行 ready 之后，在 `hold_still` 里等一个 30 秒的子进程；子进程继承了管道。
STUCK = textwrap.dedent(
    """
    import subprocess, sys

    def hold_still():
        subprocess.run([sys.executable, "-c", "import time; time.sleep(30)  # grandchild-759"])

    print("ready", flush=True)
    hold_still()
    """
)


def start_stuck(*python_args: str) -> subprocess.Popen[str]:
    proc = subprocess.Popen(
        [sys.executable, *python_args, "-c", STUCK],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    assert proc.stdout.readline() == "ready\n"
    return proc


def running_commands() -> str:
    return subprocess.run(["ps", "-A", "-o", "args="], capture_output=True, text=True).stdout


def test_a_process_that_exits_in_time_returns_its_output() -> None:
    code = "import sys; print('out'); print('err', file=sys.stderr)"
    proc = subprocess.Popen(
        [sys.executable, "-c", code], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True
    )

    assert communicate_or_dump(proc) == ("out\n", "err\n")


def test_a_process_that_does_not_exit_fails_saying_where_it_is_stuck() -> None:
    proc = start_stuck("-X", "faulthandler")

    with pytest.raises(AssertionError) as raised:
        communicate_or_dump(proc, timeout=0.5)

    message = str(raised.value)
    assert "等了 0.5 秒" in message
    # 调用栈：停在 hold_still 里，再往里是 subprocess 的等待。
    assert "in hold_still" in message
    assert "subprocess.py" in message
    # 子进程：命令行里认得出是哪个。
    assert "grandchild-759" in message


def test_the_process_and_its_children_are_gone_after_the_failure() -> None:
    proc = start_stuck("-X", "faulthandler")

    with pytest.raises(AssertionError):
        communicate_or_dump(proc, timeout=0.5)

    assert proc.poll() is not None
    wait_for(lambda: "grandchild-759" not in running_commands(), 5, what="子进程退出")


def test_a_process_without_faulthandler_still_fails_with_its_children() -> None:
    proc = start_stuck()

    with pytest.raises(AssertionError) as raised:
        communicate_or_dump(proc, timeout=0.5)

    assert "grandchild-759" in str(raised.value)
    assert "in hold_still" not in str(raised.value)
    assert proc.poll() is not None
