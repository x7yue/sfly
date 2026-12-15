"""动作测试共用的准备：造一个把事件写进文件的 `Context`，并读它写下的 JSON 行。

事件的格式由 `#356`、`#357` 的实现按它解析：一行一个 JSON 对象，`type` 区分种类，
时间是毫秒时间戳（`ts`）和单调时钟（`mono`）。这里的 `events()` 每次只解析新增的部分，
所以用例可以在动作进行到一半时反复看已经写到哪儿了。
"""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from sfly import Context, TaskInfo

SECRET = "ZEBRA-secret-token-0123456789"


def fragments(secret: str, size: int = 4) -> list[str]:
    """secret 值里每一段 `size` 个字符。"""
    return [secret[i : i + size] for i in range(len(secret) - size + 1)]


def make_context(tmp_path: Path) -> tuple[Context, Callable[[], list[dict[str, Any]]]]:
    """一个把事件写进文件的 `Context`，和读出到目前为止所有事件的函数（每次只解析新增的部分）。"""
    path = tmp_path / "events.jsonl"
    ctx = Context(
        events_path=path, cancel_path=None, artifacts_dir=None, artifacts_url=None, task=TaskInfo()
    )
    parsed: list[dict[str, Any]] = []
    offset = 0

    def events() -> list[dict[str, Any]]:
        nonlocal offset
        if path.exists():
            with path.open("rb") as f:
                f.seek(offset)
                data = f.read()
            complete = data[: data.rfind(b"\n") + 1]
            offset += len(complete)
            parsed.extend(json.loads(line) for line in complete.splitlines())
        return parsed

    return ctx, events


def without_times(event: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in event.items() if k not in ("ts", "mono")}


def only(events: list[dict[str, Any]], *types: str) -> list[dict[str, Any]]:
    return [e for e in events if e["type"] in types]
