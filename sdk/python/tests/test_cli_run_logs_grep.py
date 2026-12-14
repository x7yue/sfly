"""`sfly run logs --grep/--context`：关键字搜索（#459）。

控制面在打码之后的正文上按关键字（不区分大小写的纯子串）筛，`tail` 数的是匹配行，每个匹配
前后带 `context` 行。命令行：
- 两个参数原样传给控制面，`--context` 只在有 `--grep` 时给；
- 跨页时只数匹配行，凑够 `--tail` 个匹配就停；页里 0 行但游标前进时接着读；
- `--context` 不能单独给，`--all` 不能和它们一起用；
- 继续读的提示带着这两个参数（游标只对同一组筛选有效）；
- 关键字或上下文行数不合法时命令行直接报错，不发请求。
这里用假的控制面客户端，页的内容直接给定。
"""

from __future__ import annotations

import argparse
import io
from types import SimpleNamespace
from typing import Any

import pytest

from sfly.cli.errors import CliError
from sfly.cli.output import Output
from sfly.cli.run_logs import (
    _MAX_CONTEXT,
    _MAX_GREP_CHARS,
    DEFAULT_TAIL,
    Selection,
    _logs,
    read_logs,
)

RUN = "11111111-1111-4111-8111-111111111111"
CHAIN = "22222222-2222-4222-8222-222222222222"
TASK_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
TASK = "b" * 36


def _run_view() -> dict[str, Any]:
    return {
        "id": RUN,
        "chains": [
            {
                "id": CHAIN,
                "name": None,
                "nodes": [
                    {
                        "node_id": "a",
                        "kind": "package",
                        "attempts": [{"task_id": TASK, "status": "success"}],
                    }
                ],
            }
        ],
    }


def _line(seq: int, texts: str, *, task: str = TASK) -> dict[str, Any]:
    return {
        "seq": seq,
        "time": f"2026-01-01T00:00:{seq:02d}.000Z",
        "agent_time": None,
        "source": "stdout",
        "level": "info",
        "text": texts,
        "task_id": task,
        "chain_instance_id": CHAIN,
        "subflow": None,
        "node_id": "a",
        "attempt": 1,
    }


def _page(
    lines: list[dict[str, Any]],
    *,
    before: str,
    after: str,
    reached_start: bool = True,
    reached_end: bool = True,
) -> dict[str, Any]:
    return {
        "run_id": RUN,
        "lines": lines,
        "before": before,
        "after": after,
        "reached_start": reached_start,
        "reached_end": reached_end,
        "live_after": after,
        "truncated_tasks": [],
        "expired": False,
        "file_problems": [],
        "file_problems_total": 0,
    }


class FakeClient:
    def __init__(self, *pages: dict[str, Any]) -> None:
        self.pages = list(pages)
        self.calls: list[dict[str, Any]] = []

    def get(self, path: str, query: dict[str, Any] | None = None) -> dict[str, Any]:
        if path == f"/runs/{RUN}":
            return _run_view()
        assert path == f"/runs/{RUN}/logs", path
        self.calls.append(dict(query or {}))
        return self.pages.pop(0)


def _args(**over: Any) -> argparse.Namespace:
    options: dict[str, Any] = {
        "run": RUN,
        "all": None,
        "failed": False,
        "node": None,
        "level": None,
        "grep": None,
        "context": None,
        "before": None,
        "after": None,
        "tail": DEFAULT_TAIL,
    }
    return argparse.Namespace(**{**options, **over})


def _logs_out(client: FakeClient, **over: Any) -> tuple[str, str]:
    stdout, stderr = io.StringIO(), io.StringIO()
    session = SimpleNamespace(
        client=client, out=Output(json_mode=False, stdout=stdout, stderr=stderr)
    )
    _logs(session, _args(**over))  # type: ignore[arg-type]
    return stdout.getvalue(), stderr.getvalue()


def test_grep_and_context_are_passed_to_the_page_request() -> None:
    client = FakeClient(_page([_line(1, "boom here")], before="b0", after="a0"))
    read = read_logs(
        client,  # type: ignore[arg-type]
        RUN,
        _selection(),
        tail=5,
        level=None,
        before=None,
        after=None,
        grep="Boom",
        context=2,
    )
    assert [line["text"] for line in read.lines] == ["boom here"]
    assert client.calls == [
        {
            "limit": 5,
            "nodes": None,
            "level": None,
            "grep": "Boom",
            "context": 2,
            "before": None,
        }
    ]


def test_context_is_not_sent_without_grep() -> None:
    client = FakeClient(_page([_line(1, "plain")], before="b0", after="a0"))
    read_logs(
        client,  # type: ignore[arg-type]
        RUN,
        _selection(),
        tail=5,
        level=None,
        before=None,
        after=None,
    )
    assert client.calls[0]["grep"] is None
    assert client.calls[0]["context"] is None


def test_tail_counts_matches_across_pages_not_context_lines() -> None:
    # 第一页 3 行里只有 1 个匹配（另外两行是带出来的上下文），还差 1 个匹配，要接着读。
    first = _page(
        [_line(1, "before"), _line(2, "hit one"), _line(3, "after")],
        before="b1",
        after="a1",
        reached_start=False,
    )
    second = _page([_line(4, "hit two"), _line(5, "tail")], before="b2", after="a2")
    client = FakeClient(first, second)
    read = read_logs(
        client,  # type: ignore[arg-type]
        RUN,
        _selection(),
        tail=2,
        level=None,
        before=None,
        after=None,
        grep="hit",
        context=1,
    )
    assert [line["text"] for line in read.lines] == [
        "hit two",
        "tail",
        "before",
        "hit one",
        "after",
    ]
    # 第二页只要剩下的 1 个匹配。
    assert [call["limit"] for call in client.calls] == [2, 1]
    assert client.calls[1]["before"] == "b1"


def test_empty_page_with_advancing_cursor_keeps_reading() -> None:
    # 稀有的关键字：先翻到一页 0 行，游标前进了，接着读才拿到匹配。
    empty = _page([], before="b1", after="a1", reached_start=False)
    found = _page([_line(9, "the only hit")], before="b2", after="a2")
    client = FakeClient(empty, found)
    read = read_logs(
        client,  # type: ignore[arg-type]
        RUN,
        _selection(),
        tail=10,
        level=None,
        before=None,
        after=None,
        grep="only",
    )
    assert [line["text"] for line in read.lines] == ["the only hit"]
    assert len(client.calls) == 2


def test_continue_hint_keeps_grep_and_context() -> None:
    page = _page([_line(1, "hit")], before="b1", after="a1", reached_start=False)
    client = FakeClient(page)
    stdout, _ = _logs_out(client, grep="hit", context=1, tail=1)
    assert "--grep hit" in stdout
    assert "--context 1" in stdout
    assert "--before b1" in stdout


def test_no_match_says_no_matching_logs() -> None:
    client = FakeClient(_page([], before="b0", after="a0"))
    stdout, _ = _logs_out(client, grep="nothing")
    assert "没有符合条件的日志" in stdout


def test_context_without_grep_is_rejected_before_any_request() -> None:
    client = FakeClient()
    with pytest.raises(CliError) as caught:
        _logs_out(client, context=2)
    assert caught.value.code == "invalid_options"
    assert client.calls == []


def test_all_cannot_be_combined_with_grep() -> None:
    client = FakeClient()
    with pytest.raises(CliError) as caught:
        _logs_out(client, all="logs.jsonl", grep="hit")
    assert caught.value.code == "invalid_options"
    assert "--grep" in caught.value.message
    assert client.calls == []


@pytest.mark.parametrize(
    "text, ok",
    [
        ("x" * _MAX_GREP_CHARS, True),
        ("x" * (_MAX_GREP_CHARS + 1), False),
        # 一个 emoji 是 2 个 UTF-16 编码单元：100 个正好到上限，101 个超了。
        ("\N{FIRE}" * 100, True),
        ("\N{FIRE}" * 101, False),
        ("", False),
    ],
)
def test_grep_text_limit_counts_utf16_units(text: str, ok: bool) -> None:
    from sfly.cli.run_logs import _grep_text

    if ok:
        assert _grep_text(text) == text
    else:
        with pytest.raises(argparse.ArgumentTypeError):
            _grep_text(text)


@pytest.mark.parametrize("text, expected", [("0", 0), (str(_MAX_CONTEXT), _MAX_CONTEXT)])
def test_context_lines_accepts_the_range(text: str, expected: int) -> None:
    from sfly.cli.run_logs import _context_lines

    assert _context_lines(text) == expected


@pytest.mark.parametrize("text", ["-1", str(_MAX_CONTEXT + 1), "x"])
def test_context_lines_rejects_out_of_range(text: str) -> None:
    from sfly.cli.run_logs import _context_lines

    with pytest.raises(argparse.ArgumentTypeError):
        _context_lines(text)


def _selection() -> Selection:
    return Selection(nodes=None, task_ids=None)
