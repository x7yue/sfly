"""持续上报遥测的桩节点（#1166）。"""

from __future__ import annotations

import os
import time
from typing import Any

from sfly import Context, node


@node(title="持续上报遥测", outputs=["batches"])
def drip(
    ctx: Context,
    batches: int = 20,
    interval: float = 0.05,
    release_file: str | None = None,
) -> dict[str, Any]:
    """「确认才释放」的测试用（#1166）：每隔 interval 秒写一行日志、一个指标点、一个动作明细和摘要。

    给了 release_file 时，发完 batches 批之后等这个文件出现再成功：连接被掐断期间任务一直活着，
    Agent 重连后要从确认点之后重发。
    `ctx.action` 从 SDK 0.4.0 起才有：在上一个 Release 的 SDK 上这个节点不能运行。
    """
    for i in range(batches):
        ctx.log.info("drip %d", i)
        ctx.metric("drip", float(i))
        with ctx.action("持续上报", 批次=i):
            pass
        time.sleep(interval)
    if release_file is not None:
        deadline = time.monotonic() + 120
        while not os.path.exists(release_file):
            if time.monotonic() > deadline:
                raise TimeoutError(f"{release_file} 没有出现")
            time.sleep(0.05)
    return {"batches": batches}
