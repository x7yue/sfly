"""`ctx.action` 与 `ctx.mark` 写下的事件：格式与时间（规格 #345 的 SDK 部分）。

`#356`、`#357` 的实现按这个格式解析，所以这里直接读事件文件逐字段核对：
id 与父、深度、字段、两种时钟；`mono` 是系统的单调时钟；失败的事件带着异常的类型与消息。
"""

from __future__ import annotations

import time
from pathlib import Path

import pytest
from action_events import make_context, only, without_times

from sfly.actions import MAX_REASON_CHARS, TRANSPORT_MARGIN_CHARS


def test_events_carry_ids_parents_depths_fields_and_both_clocks(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)
    before = time.time() * 1000
    with ctx.action("下单", 订单=1001) as order:
        ctx.mark("收到第一笔成交", 订单=1001)
        order.note(回报="已成交")
    after = time.time() * 1000

    start, mark, end = only(events(), "action_start", "mark", "action_end")
    assert without_times(start) == {
        "type": "action_start",
        "id": 1,
        "parent": None,
        "depth": 0,
        "name": "下单",
        "fields": {"订单": "1001"},
    }
    assert without_times(mark) == {
        "type": "mark",
        "id": 2,
        "parent": 1,
        "depth": 1,
        "name": "收到第一笔成交",
        "fields": {"订单": "1001"},
    }
    assert without_times(end) == {
        "type": "action_end",
        "id": 1,
        "result": "success",
        "reason": None,
        "fields": {"回报": "已成交"},
    }
    for event in (start, mark, end):
        assert isinstance(event["ts"], int) and before - 1 <= event["ts"] <= after + 1
        assert isinstance(event["mono"], int) and event["mono"] > 0
    assert start["mono"] <= mark["mono"] <= end["mono"]


def test_mono_is_the_system_monotonic_clock_the_agent_reads(tmp_path: Path) -> None:
    # Linux 上是 CLOCK_BOOTTIME，其他系统是 CLOCK_MONOTONIC（agent/src/clock.rs）。
    clock = getattr(time, "CLOCK_BOOTTIME", getattr(time, "CLOCK_MONOTONIC", None))
    assert clock is not None
    ctx, events = make_context(tmp_path)

    low = time.clock_gettime_ns(clock) // 1_000_000
    ctx.mark("一个时刻")
    high = time.clock_gettime_ns(clock) // 1_000_000

    [mark] = only(events(), "mark")
    assert low <= mark["mono"] <= high


def test_durations_come_from_mono_so_changing_the_system_time_does_not_matter(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ctx, events = make_context(tmp_path)
    clock = {"now": 1_700_000_000.0}
    monkeypatch.setattr(time, "time", lambda: clock["now"])

    handle = ctx.action.start("改系统时间")
    time.sleep(0.05)  # noqa: TID251 让动作真的持续一小段时间，再看改了系统时间之后的耗时
    clock["now"] -= 3600  # 测试把 Agent 的系统时间往回改了一小时
    handle.end()

    start, end = only(events(), "action_start", "action_end")
    assert end["ts"] < start["ts"]
    assert end["mono"] - start["mono"] >= 50


def test_a_failure_event_has_the_exception_type_and_message(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    with pytest.raises(ValueError, match="价格"):
        with ctx.action("下单"):
            raise ValueError("价格不能为负")

    [end] = only(events(), "action_end")
    assert (end["result"], end["reason"]) == ("failed", "ValueError: 价格不能为负")


def test_a_very_long_failure_reason_is_cut_at_the_transport_limit(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    ctx.action.start("下单").fail("因" * 9000)

    [end] = only(events(), "action_end")
    sent = MAX_REASON_CHARS + TRANSPORT_MARGIN_CHARS
    assert len(end["reason"]) == sent and end["reason"].endswith("…")
    assert end["reason"][:-1] == "因" * (sent - 1)
