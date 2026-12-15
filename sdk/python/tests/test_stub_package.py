"""桩节点包（testdata/stub-package）自身的行为。"""

from __future__ import annotations

import os
import signal
from pathlib import Path
from typing import IO, Any

import pytest

from sfly import Context

STUB_SRC = Path(__file__).resolve().parents[3] / "testdata" / "stub-package" / "src"


@pytest.fixture(autouse=True)
def stub_on_path(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(STUB_SRC))


def test_stop_process_tolerates_the_process_exiting_before_it_is_signalled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from sfly_stub import stop_process

    # 竞态的确定性复现：存活检查时进程还在，发 SIGTERM 时已经退出。
    exited = False

    def kill(pid: int, sig: int) -> None:
        nonlocal exited
        if sig == signal.SIGTERM:
            exited = True
        if exited:
            raise ProcessLookupError(3, "No such process")

    monkeypatch.setattr(os, "kill", kill)

    ctx = Context(events_path=None, cancel_path=None)
    assert stop_process(ctx, pid=12345) == {"was_running": True}


def test_ready_file_means_cleanup_is_armed(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """ready_file 出现就代表 finally 一定执行（#1341）。

    竞态的确定性复现：Agent 收到 SIGTERM 后先写取消标记，再在节点主线程的检查点上抛出
    `Cancelled`（见 `sfly.Cancelled` 的说明）。这个检查点正好落在 ready 文件的 close 之后、
    `try` 第一条指令之前时，`finally` 还没装上，report_file 就写不出来——CI 里的
    `left: None`。下面把 `Cancelled` 放在 ready 的 `with` 退出时抛出，等价于信号正好落在那里。
    """
    from sfly_stub import wait_cancel

    from sfly import Cancelled

    ready, report, marker = tmp_path / "ready", tmp_path / "report", tmp_path / "cancel"

    class CancelOnClose:
        """ready 落盘之后，在紧接着的检查点上抛出 Cancelled：等价于 SIGTERM 正好落在这里。"""

        def __init__(self, f: IO[str]) -> None:
            self._f = f

        def write(self, text: str) -> int:
            return self._f.write(text)

        def __enter__(self) -> CancelOnClose:
            return self

        def __exit__(self, *exc: object) -> None:
            self._f.close()
            marker.write_text("")  # Agent 先写取消标记
            raise Cancelled("任务被终止（SIGTERM）")  # 再在检查点上变成 Cancelled

    real_open = open

    def open_ready(path: Any, *args: Any, **kwargs: Any) -> Any:
        f = real_open(path, *args, **kwargs)
        return CancelOnClose(f) if Path(path) == ready else f

    monkeypatch.setattr("sfly_stub.open", open_ready, raising=False)

    ctx = Context(events_path=None, cancel_path=marker)
    with pytest.raises(Cancelled):
        wait_cancel(ctx, str(ready), str(report))

    assert report.read_text() == "cancelled"
