"""取消的时序（#451，docs/guide/sdk-reference.md「取消与清理」的时序表）：执行器（`sfly.testing.run_node`，
和 `sfly debug` 走同一个本地执行）这一端。

平台取消时先写取消标记、再发 SIGTERM，宽限期过后强制杀掉。取消开始之后，不管节点怎么结束
（看到标记后正常返回、自己抛出 `Cancelled`、收到 SIGTERM 抛出、清理时又出错、不理 SIGTERM
被杀掉），这次尝试都记为已取消，输出丢弃；Agent 一端同样（testdata/local-protocol-cases.json
的 cancel_cases，两端共用）。
`signal_delay` 造出「标记已经设了、信号还没到」的那一段。
"""

from __future__ import annotations

from pathlib import Path

from cancel_nodes import (
    catch_own_cancelled_then_keep_running,
    fail_while_cleaning_up,
    raise_on_cancel_the_old_way,
    raise_on_cancel_then_save,
    return_on_cancel,
)

from sfly.testing import run_node


def test_a_node_that_returns_normally_after_seeing_the_marker_is_recorded_as_cancelled(
    tmp_path: Path,
) -> None:
    ready = tmp_path / "ready"
    result = run_node(
        return_on_cancel,
        {"ready_file": str(ready)},
        cancel_when=lambda partial: ready.exists(),
        signal_delay=5,
        work_dir=tmp_path / "work",
    )
    assert result.status == "cancelled", result.error
    assert result.outputs is None  # 输出丢弃
    assert result.error is not None and result.error.message == "任务已取消，已终止进程树"


def test_a_sigterm_after_the_node_raised_cancelled_itself_does_not_interrupt_its_cleanup(
    tmp_path: Path,
) -> None:
    ready, saved = tmp_path / "ready", tmp_path / "results.txt"
    result = run_node(
        raise_on_cancel_then_save,
        {"ready_file": str(ready), "saved_file": str(saved)},
        cancel_when=lambda partial: ready.exists(),
        # SIGTERM 落在 finally 保存到一半的时候。
        signal_delay=0.3,
        work_dir=tmp_path / "work",
    )
    assert result.status == "cancelled", result.error
    assert saved.read_text(encoding="utf-8") == "前半后半"
    assert [line.message for line in result.logs if line.level == "error"] == []


def test_the_deprecated_cancelled_error_still_works_and_the_log_says_what_to_use(
    tmp_path: Path,
) -> None:
    ready = tmp_path / "ready"
    result = run_node(
        raise_on_cancel_the_old_way,
        {"ready_file": str(ready)},
        cancel_when=lambda partial: ready.exists(),
        signal_delay=5,
        work_dir=tmp_path / "work",
    )
    assert result.status == "cancelled", result.error
    hints = [line for line in result.logs if "cancelled_error 已弃用" in line.message]
    assert [(line.source, line.level) for line in hints] == [("sdk", "warn")]
    assert "raise sfly.Cancelled" in hints[0].message
    assert "cancel_nodes.py 第 " in hints[0].message


def test_another_error_while_cleaning_up_after_the_sigterm_is_still_recorded_as_cancelled(
    tmp_path: Path,
) -> None:
    ready = tmp_path / "ready"
    result = run_node(
        fail_while_cleaning_up,
        {"ready_file": str(ready)},
        cancel_when=lambda partial: ready.exists(),
        work_dir=tmp_path / "work",
    )
    assert result.status == "cancelled", result.error
    # 清理时的异常照常写完整的堆栈（标准错误，ERROR 级）。
    assert any("RuntimeError: 清理时出错" in line.message for line in result.logs)


def test_a_node_that_caught_its_own_cancelled_and_kept_running_still_gets_cancelled_by_the_sigterm(
    tmp_path: Path,
) -> None:
    """节点自己 raise、接住、接着跑（#995 第 1 轮复审的反例）：之后平台取消送达的 SIGTERM 照样抛出
    `Cancelled`，节点在宽限期里清理完退出，不是等到宽限期满被强制杀掉。"""
    ready, cleaned = tmp_path / "ready", tmp_path / "cleaned.txt"
    result = run_node(
        catch_own_cancelled_then_keep_running,
        {"ready_file": str(ready), "cleaned_file": str(cleaned)},
        cancel_when=lambda partial: ready.exists(),
        grace=3,
        work_dir=tmp_path / "work",
    )
    assert result.status == "cancelled", result.error
    assert cleaned.read_text(encoding="utf-8") == "清理了"
