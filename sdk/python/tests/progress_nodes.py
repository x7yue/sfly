"""进度说明的上限测试用的节点（`test_progress_limits.py` 通过 `sfly.testing.run_node` 执行）。"""

from __future__ import annotations

from sfly import Context, node
from sfly.actions import MAX_PROGRESS_MESSAGE_CHARS


@node(outputs=[])
def long_progress(ctx: Context) -> None:
    ctx.progress(1, 3, "说" * (MAX_PROGRESS_MESSAGE_CHARS + 5))
    ctx.progress(2, 3, "p" * MAX_PROGRESS_MESSAGE_CHARS)
    ctx.progress(3, 3, "短")
