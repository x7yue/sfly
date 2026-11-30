"""取消时序测试用的节点（`test_cancel_timing.py` 通过 `sfly.testing.run_node` 执行）。"""

from __future__ import annotations

import time
from pathlib import Path

import sfly
from sfly import Context, node


def _wait_for_cancel(ctx: Context, ready_file: str) -> None:
    Path(ready_file).write_text("", encoding="utf-8")
    while not ctx.cancelled():
        time.sleep(0.01)  # noqa: TID251 节点里等取消标记


@node(outputs=[])
def return_on_cancel(ctx: Context, ready_file: str) -> dict[str, bool]:
    """看到取消标记之后不抛异常，当作做完了正常返回。"""
    _wait_for_cancel(ctx, ready_file)
    return {"done": True}


@node(outputs=[])
def raise_on_cancel_then_save(ctx: Context, ready_file: str, saved_file: str) -> None:
    """看到取消标记之后自己抛出 `sfly.Cancelled`，`finally` 里分两次、隔 0.6 秒保存结果：
    随后送达的 SIGTERM 不能打断它。"""
    try:
        _wait_for_cancel(ctx, ready_file)
        raise sfly.Cancelled("节点发现取消，停止下单")
    finally:
        with open(saved_file, "w", encoding="utf-8") as f:
            f.write("前半")
            f.flush()
            time.sleep(0.6)  # noqa: TID251 保存到一半时让 SIGTERM 送达
            f.write("后半")


@node(outputs=[])
def raise_on_cancel_the_old_way(ctx: Context, ready_file: str) -> None:
    """还在用已弃用的 `sfly.context.cancelled_error`：照样能用，日志里有一行改用新写法的提示。"""
    from sfly.context import cancelled_error

    _wait_for_cancel(ctx, ready_file)
    raise cancelled_error("节点发现取消")


@node(outputs=[])
def fail_while_cleaning_up(ctx: Context, ready_file: str) -> None:
    """收到 `Cancelled` 之后清理时又抛出别的异常。"""
    try:
        Path(ready_file).write_text("", encoding="utf-8")
        while True:
            time.sleep(0.01)  # noqa: TID251 节点一直在跑，等取消
    finally:
        raise RuntimeError("清理时出错")


@node(outputs=[])
def catch_own_cancelled_then_keep_running(ctx: Context, ready_file: str, cleaned_file: str) -> None:
    """节点自己 `raise sfly.Cancelled`、自己接住、接着跑（例如放弃这一轮重来）；之后平台取消时
    送达的 SIGTERM 照样在它的代码里抛出 `Cancelled`，`finally` 里的清理执行得到。"""
    try:
        raise sfly.Cancelled("放弃这一轮")
    except sfly.Cancelled:
        pass
    try:
        Path(ready_file).write_text("", encoding="utf-8")
        while True:
            time.sleep(0.01)  # noqa: TID251 节点接着跑，等平台取消
    finally:
        Path(cleaned_file).write_text("清理了", encoding="utf-8")
