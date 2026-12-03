"""进度的说明文字的上限（#744）：SDK 只在比显示的上限多 `TRANSPORT_MARGIN_CHARS` 个字符处截断
并警告一次，本地执行记下的是截到显示上限之后的样子
（控制面的部分在 `apps/server/test/action-text-limits.test.ts`）。"""

from __future__ import annotations

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from progress_nodes import long_progress

from sfly import Context, TaskInfo
from sfly.actions import MAX_PROGRESS_MESSAGE_CHARS, TRANSPORT_MARGIN_CHARS
from sfly.testing import run_node


def make_context(tmp_path: Path) -> tuple[Context, Callable[[], list[dict[str, Any]]]]:
    path = tmp_path / "events.jsonl"
    ctx = Context(
        events_path=path, cancel_path=None, artifacts_dir=None, artifacts_url=None, task=TaskInfo()
    )

    def events() -> list[dict[str, Any]]:
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines()]

    return ctx, events


def only(events: list[dict[str, Any]], *types: str) -> list[dict[str, Any]]:
    return [e for e in events if e["type"] in types]


def test_a_very_long_progress_message_is_cut_at_the_transport_limit_with_one_warning(
    tmp_path: Path,
) -> None:
    ctx, events = make_context(tmp_path)

    ctx.progress(1, 3, "说" * 9000)
    ctx.progress(2, 3, "又" * 9000)
    ctx.progress(3, 3, "短")

    progress = only(events(), "progress")
    sent = MAX_PROGRESS_MESSAGE_CHARS + TRANSPORT_MARGIN_CHARS
    assert [len(p["message"]) for p in progress] == [sent, sent, 1]
    warnings = [e for e in events() if e["type"] == "log" and e["level"] == "warn"]
    assert len(warnings) == 1
    assert "ctx.progress" in warnings[0]["message"]
    assert str(MAX_PROGRESS_MESSAGE_CHARS) in warnings[0]["message"]


def test_a_progress_message_within_the_transport_margin_is_sent_whole_and_not_warned(
    tmp_path: Path,
) -> None:
    ctx, events = make_context(tmp_path)

    ctx.progress(1, None, "x" * (MAX_PROGRESS_MESSAGE_CHARS + TRANSPORT_MARGIN_CHARS))

    [progress] = only(events(), "progress")
    assert len(progress["message"]) == MAX_PROGRESS_MESSAGE_CHARS + TRANSPORT_MARGIN_CHARS
    assert [e for e in events() if e["type"] == "log"] == []


def test_local_execution_records_a_progress_message_cut_to_the_display_limit() -> None:
    """真的走 `sfly.testing.run_node`（本地执行读事件管道的路径）：
    `Execution.progress` 里记下的是截到显示上限之后的样子。"""
    result = run_node(long_progress)

    assert result.status == "success", result.error
    messages = [p.message for p in result.progress]
    assert messages == [
        "说" * (MAX_PROGRESS_MESSAGE_CHARS - 1) + "…",
        "p" * MAX_PROGRESS_MESSAGE_CHARS,
        "短",
    ]
