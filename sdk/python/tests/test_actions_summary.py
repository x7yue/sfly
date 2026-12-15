"""`ctx.action` 与 `ctx.mark` 的摘要（规格 #345 的 SDK 部分，字节上界见 #726）。

通过 `sfly.testing.run_node` 看节点最后记下的 `action_summary`，以及直接构造 `Context`
读它写下的 `action_summary` 事件：跑着的、最近的、按名称的计数，列出什么、
放不下时按什么顺序丢弃，序列化之后不超过多少字节，还有每秒最多发一份。
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import pytest
from action_events import SECRET, fragments, make_context, only, without_times
from action_nodes import leave_unfinished, long_texts, summary_while_running
from polling import wait_for

from sfly.actions import (
    _NAME_ENTRY_OVERHEAD,
    MAX_NAME_CHARS,
    MAX_REASON_CHARS,
    MAX_SUMMARY_BYTES,
    MAX_SUMMARY_NAMES,
    MAX_VALUE_CHARS,
    NAMES_BUDGET_BYTES,
    TRANSPORT_MARGIN_CHARS,
    Actions,
)
from sfly.context import _dumps
from sfly.testing import ActionSummary, Execution, run_node

# ---- 摘要 ----


def test_summary_has_what_is_running_the_recent_ones_and_the_counts() -> None:
    seen: list[ActionSummary] = []

    def cancel_when(partial: Execution) -> bool:
        summary = partial.action_summary
        if summary is not None and {r.name for r in summary.running} == {"保持", "等回报"}:
            seen.append(summary)
        return bool(seen)

    result = run_node(summary_while_running, cancel_when=cancel_when)

    assert result.status == "cancelled"
    summary = seen[0]
    assert [(n.name, n.total, n.failed) for n in summary.names] == [
        ("下单", 4, 1),
        ("保持", 1, 0),
        ("进入保持", 1, 0),
        ("等回报", 1, 0),
    ]
    assert [(n.name, n.reported) for n in summary.names] == [
        ("下单", 4),
        ("保持", 1),
        ("进入保持", 1),
        ("等回报", 1),
    ]
    assert (summary.total, summary.reported, summary.capped_ts) == (7, 7, None)
    assert all(n.capped_ts is None for n in summary.names)
    hold, waiting = summary.running
    assert (hold.name, hold.parent, hold.depth, hold.result) == ("保持", None, 0, None)
    assert hold.fields == {"时长": "4h", "阶段": "加压"}
    assert (waiting.parent, waiting.depth, waiting.fields) == (hold.id, 1, {"订单": "4"})
    # 最近结束的在前。
    assert [(r.fields["订单"], r.result) for r in summary.recent] == [
        ("3", "failed"),
        ("2", "success"),
        ("1", "success"),
        ("0", "success"),
    ]
    [failed] = summary.recent_failed
    assert (failed.fields["订单"], failed.reason) == ("3", "拒单")
    assert failed.duration_ms is not None


def test_a_change_made_just_before_the_node_ends_is_still_in_the_final_summary() -> None:
    result = run_node(leave_unfinished)

    # 第一个动作开始时就发了一份摘要，第二个动作的变化不满一秒，靠退出时再发一次才到。
    assert result.action_summary is not None
    assert result.action_summary.total == 2
    assert [r.name for r in result.action_summary.recent] == ["正常结束"]


class _Sink:
    """记下每份摘要序列化之后的字节数（含换行）和最后一份摘要；别的事件丢掉。"""

    def __init__(self) -> None:
        self.last: dict[str, Any] | None = None
        self.sizes: list[int] = []

    def write(self, event: dict[str, Any]) -> None:
        if event["type"] == "action_summary":
            self.last = event
            self.sizes.append(len(_dumps(event).encode()) + 1)


def sink_actions() -> tuple[Actions, _Sink]:
    sink = _Sink()
    seen: set[tuple[str, str]] = set()

    def warn(reason: str, name: str, message: str) -> None:
        seen.add((reason, name))

    actions = Actions(sink, warn)  # type: ignore[arg-type]
    actions.warned = seen  # type: ignore[attr-defined]
    return actions, sink


def fill_with_the_longest_texts(actions: Actions, char: str, *, names: int) -> None:
    """名称、字段的键和值、失败原因都取 SDK 能发出的最长：正在做的 60 个（超过列表的 50 个）、
    结束的 25 个（其中 6 个失败，超过最近失败的 5 个）、`names` 种名称各一个标记。"""
    name = char * (MAX_NAME_CHARS + TRANSPORT_MARGIN_CHARS - 8)
    fields = {
        f"{k}{char * (MAX_NAME_CHARS + TRANSPORT_MARGIN_CHARS - 1)}": char
        * (MAX_VALUE_CHARS + TRANSPORT_MARGIN_CHARS)
        for k in range(8)
    }
    reason = char * (MAX_REASON_CHARS + TRANSPORT_MARGIN_CHARS + 100)
    for i in range(60):
        actions.start(f"进行中{i:02d}{name}", **fields)  # type: ignore[arg-type]
    for i in range(25):
        handle = actions.start(f"结束{i:02d}{name}", **fields)  # type: ignore[arg-type]
        handle.fail(reason) if i < 6 else handle.end()
    for i in range(names):
        actions.mark(f"{i:05d}{name}")
    actions.flush()


@pytest.mark.parametrize(
    "char", ["名", "\U00020000", "\x01"], ids=["三字节", "四字节", "要转义的控制字符"]
)
def test_a_summary_never_exceeds_the_byte_budget_whatever_the_texts_are(char: str) -> None:
    """名称、字段、失败原因在传输时各自可以比显示的上限多四千多个字符（3 字节、4 字节、转义成 6
    字节的
    字符各有各的写出来的大小）：1000 种名称加三个列表列满，不设字节预算时是几十 MiB。
    按写出去的字节算。"""
    actions, sink = sink_actions()
    fill_with_the_longest_texts(actions, char, names=MAX_SUMMARY_NAMES + 200)

    assert sink.last is not None
    assert max(sink.sizes) <= MAX_SUMMARY_BYTES
    summary = sink.last
    # 名称表放不下：按第一次出现的先后进，进了就不出；剩下的合并成 unlisted
    assert summary["names_complete"] is False
    assert 0 < len(summary["names"]) < MAX_SUMMARY_NAMES
    assert (
        summary["unlisted"]["total"] + sum(n["total"] for n in summary["names"]) == summary["total"]
    )
    names_bytes = sum(len(_dumps(n).encode()) + 2 for n in summary["names"])
    assert names_bytes <= NAMES_BUDGET_BYTES
    # 最近失败的最后省：名称表放不下三个列表时，它们里至少还留着最近失败的
    assert summary["failed"] == 6
    assert summary["recent_failed"], "最近失败的先留"
    # 列表装不下时标明
    if len(summary["running"]) < 50 or len(summary["recent"]) < 20:
        assert summary["lists_trimmed"] is True
    if len(summary["running"]) < 60:
        assert summary["running_complete"] is False


def test_normal_names_and_full_lists_fit_far_below_the_budget_and_nothing_is_trimmed() -> None:
    """名称几十个字符的正常用法：1000 种名称加三个列表列满，远小于预算，行为不变。"""
    actions, sink = sink_actions()
    for i in range(920):  # 加上下面的 75 个，名称一共不超过 1000 种
        actions.mark(f"订单{i:04d}的处理与回报流程节点名称")
    for i in range(50):
        actions.start(f"进行中{i}", 订单=i, 价格="1.5", 账户="acc-1")
    for i in range(25):
        h = actions.start(f"结束{i}", 订单=i)
        h.fail("拒单：余额不足") if i < 8 else h.end()
    actions.flush()

    assert sink.last is not None
    summary = sink.last
    assert (summary["names_complete"], summary["unlisted"]) == (True, None)
    assert (len(summary["running"]), len(summary["recent"]), len(summary["recent_failed"])) == (
        50,
        20,
        5,
    )
    assert (summary["running_complete"], summary["lists_trimmed"]) == (True, False)
    assert sink.sizes[-1] < MAX_SUMMARY_BYTES // 4  # 量到的约 0.15 MiB（见 perf726）


def test_when_the_lists_do_not_fit_the_lowest_priority_is_dropped_first_and_it_is_marked(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """三个列表按「最近失败的、正在做的、最近结束的」的先后留；一项装不下就停，后面的列表不再装。"""
    actions, sink = sink_actions()
    actions.mark("m")
    for i in range(3):
        actions.start(f"进行中{i}", 说明="x" * 100)
    for i in range(4):
        actions.start(f"结束{i}", 说明="x" * 100).end()
    for i in range(2):
        actions.start(f"失败{i}", 说明="x" * 100).fail("拒单")
    actions.flush()
    assert sink.last is not None
    full = sink.last

    def cost(entries: list[dict[str, Any]]) -> list[int]:
        return [len(_dumps(e).encode()) + 2 for e in entries]

    failed, running, recent = (
        cost(full["recent_failed"]),
        cost(full["running"]),
        cost(full["recent"]),
    )
    assert (len(failed), len(running), len(recent)) == (2, 3, 6)  # 结束的 4 个加失败的 2 个
    # 装列表之前的大小（两个标记都按最长的写：`false`）
    empty = {**full, "running": [], "recent": [], "recent_failed": [], "running_complete": False}
    base = len(_dumps(empty).encode()) + 1

    def with_room(room: int) -> dict[str, Any]:
        monkeypatch.setattr("sfly.actions.MAX_SUMMARY_BYTES", base + room)
        actions._dirty = True
        actions.flush()
        assert sink.last is not None
        assert sink.sizes[-1] <= base + room  # 实际的大小不超过预算，差一个字节也不行
        return sink.last

    # 差一个字节：最近结束的少最后一项（最老的），别的都在
    a = with_room(sum(failed) + sum(running) + sum(recent) - 1)
    assert (len(a["recent_failed"]), len(a["running"]), len(a["recent"])) == (2, 3, 5)
    assert (a["lists_trimmed"], a["running_complete"]) == (True, True)
    # 少到正在做的最后一个装不下：最近结束的一项也不留（优先级低的先省），最近失败的都在
    b = with_room(sum(failed) + sum(running) - 1)
    assert (len(b["recent_failed"]), len(b["running"]), len(b["recent"])) == (2, 2, 0)
    assert (b["lists_trimmed"], b["running_complete"]) == (True, False)
    # 只装得下最近失败的第一项（最近的）
    c = with_room(failed[0])
    assert [e["name"] for e in c["recent_failed"]] == ["失败1"]
    assert (c["running"], c["recent"]) == ([], [])
    assert (c["lists_trimmed"], c["running_complete"]) == (True, False)
    # 什么都装不下：三个列表都空，摘要的其余部分照旧
    d = with_room(0)
    assert (d["recent_failed"], d["running"], d["recent"]) == ([], [], [])
    assert (d["total"], d["failed"]) == (full["total"], 2)


def test_one_entry_that_does_not_fit_stops_the_fitting_even_if_a_later_smaller_one_would(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """装不下一项就停：它后面更小的、更低优先级的项也不再装（省去的永远是优先级低的，不会出现高优先级的
    列表缺了一项、低优先级的列表却装进来更小的）。"""
    actions, sink = sink_actions()
    actions.start("失败").fail("拒单")  # 最近失败的 1 项，也在最近结束的里
    big = actions.start("很长的进行中" + "名" * 2000)  # 正在做的这一项很大
    actions.start("小").end()  # 最近结束的里还有一个很小的
    actions.flush()
    assert sink.last is not None
    failed_cost = len(_dumps(sink.last["recent_failed"][0]).encode()) + 2
    big_cost = len(_dumps(sink.last["running"][0]).encode()) + 2
    small_cost = len(_dumps(sink.last["recent"][0]).encode()) + 2  # 最近结束的第一项（最近的在前）
    assert big_cost > 3 * small_cost > 0
    empty = {
        **sink.last,
        "running": [],
        "recent": [],
        "recent_failed": [],
        "running_complete": False,
    }
    base = len(_dumps(empty).encode()) + 1
    # 装得下最近失败的那一项和最近结束的那个小的，装不下正在做的那个大的
    monkeypatch.setattr("sfly.actions.MAX_SUMMARY_BYTES", base + failed_cost + small_cost + 1)
    actions._dirty = True
    actions.flush()
    summary = sink.last
    assert [e["name"] for e in summary["recent_failed"]] == ["失败"]
    assert summary["running"] == []
    assert summary["recent"] == [], "正在做的装不下就停，后面最近结束的里更小的那一项也不装"
    assert (summary["lists_trimmed"], summary["running_complete"]) == (True, False)
    big.end()


def test_running_complete_says_whether_every_running_action_is_listed() -> None:
    actions, sink = sink_actions()
    for i in range(50):
        actions.start(f"a{i}")
    actions.flush()
    assert sink.last is not None and sink.last["running_complete"] is True  # 正好 50 个：全部
    actions.start("a50")
    actions._dirty = True
    actions.flush()
    assert sink.last["running_complete"] is False and len(sink.last["running"]) == 50


def test_a_name_that_does_not_fit_the_names_budget_goes_to_the_shared_one(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """名称太长、名称表的字节预算放不下时，这一种并进共用的一份（警告一次）；后面放得下的名称照常进表。"""
    monkeypatch.setattr("sfly.actions.NAMES_BUDGET_BYTES", 1200)
    actions, sink = sink_actions()
    actions.mark("短")
    actions.mark("长" * 900)  # 放不下
    actions.mark("长" * 901)  # 放不下，另一种
    actions.mark("又短")
    actions.mark("长" * 900)  # 同一种名称再来：还是共用的那一份
    actions.flush()
    assert sink.last is not None
    assert [n["name"] for n in sink.last["names"]] == ["短", "又短"]
    assert sink.last["unlisted"] == {"total": 3, "failed": 0, "reported": 3}
    assert sink.last["names_complete"] is False
    warned = actions.warned  # type: ignore[attr-defined]
    assert [r for r, _ in warned if r == "names-over-bytes"] == ["names-over-bytes"]
    assert len(actions._names) == 2  # 记名称的表也没有记它们


def test_the_names_budget_bounds_every_table_entry_even_with_the_biggest_counters() -> None:
    """名称表一项最多占的字节（计数取最大的位数）：进表时按它记账，所以名称表的大小有上界。"""
    entry = {
        "name": "",
        "total": 10**15 - 1,
        "failed": 10**15 - 1,
        "reported": 10**15 - 1,
        "capped_ts": 10**15 - 1,
        "capped_mono": 10**15 - 1,
    }
    assert len(_dumps(entry).encode()) - 2 + 2 <= _NAME_ENTRY_OVERHEAD


def test_warnings_never_quote_the_cut_text(tmp_path: Path) -> None:
    """警告里不写名称、字段值被截断后的内容：截断会把里面的 secret 值切成两半，
    前半截控制面认不出来。"""
    ctx, events = make_context(tmp_path)
    long_name = "n" * (MAX_NAME_CHARS - 10) + SECRET
    long_value = "v" * (MAX_VALUE_CHARS - 10) + SECRET

    long_key = "k" * (MAX_NAME_CHARS - 10) + SECRET
    with ctx.action(long_name, **{long_key: long_value}):
        pass
    ctx.mark(long_name, 内容=long_value)
    handle = ctx.action.start(long_name)
    handle.end()
    handle.end()  # 再结束一次：警告里引用动作的名称

    warnings = [e["message"] for e in only(events(), "log") if e["level"] == "warn"]
    assert any("名称" in w for w in warnings) and any("字段值" in w for w in warnings), warnings
    assert any("已经结束" in w for w in warnings), warnings
    for warning in warnings:
        assert not any(piece in warning for piece in fragments(SECRET)), warning
    # 写的是长度和上限
    assert any(str(len(long_name)) in w and str(MAX_NAME_CHARS) in w for w in warnings), warnings
    assert any(str(len(long_value)) in w and str(MAX_VALUE_CHARS) in w for w in warnings), warnings


def test_the_summary_carries_the_full_name_not_the_one_used_for_counting(tmp_path: Path) -> None:
    """摘要里正在做的、最近结束的、最近失败的动作，名称是发出去的完整的那个（控制面按它先打码再截到上限）；
    计数用的前 MAX_NAME_CHARS 个字符只在 SDK 内部。"""
    ctx, events = make_context(tmp_path)
    name = "名" * (MAX_NAME_CHARS + 30)
    running = ctx.action.start(name + "-进行中")
    ctx.action.start(name + "-结束").end()
    ctx.action.start(name + "-失败").fail("原因")
    wait_for(lambda: bool(only(events(), "action_summary")))
    running.end()
    last = only(events(), "action_summary")[-1]
    entries = [*last["running"], *last["recent"], *last["recent_failed"]]
    assert entries, last
    for entry in entries:
        assert len(entry["name"]) == MAX_NAME_CHARS + 30 + len("-进行中"), entry["name"][-8:]
    assert last["names"][0]["name"] == name + "-进行中"


def test_a_field_key_is_cut_only_at_the_transport_limit_and_the_warning_does_not_quote_it(
    tmp_path: Path,
) -> None:
    ctx, events = make_context(tmp_path)
    key = "键" * (MAX_NAME_CHARS + TRANSPORT_MARGIN_CHARS + 50)
    secret_key = "k" * (MAX_NAME_CHARS - 10) + SECRET

    # 字段的键是任意字符串：mypy 担心某个键恰好叫 parent，这里的键不是
    ctx.action.start("动作", **{key: "值", secret_key: "值"}).end()  # type: ignore[arg-type]

    [start] = only(events(), "action_start")
    assert "键" * (MAX_NAME_CHARS + TRANSPORT_MARGIN_CHARS) in start["fields"]
    assert secret_key in start["fields"]  # 比上限长但没有到传输上限：整个发出去
    warnings = [e["message"] for e in only(events(), "log") if e["level"] == "warn"]
    assert len(warnings) == 1 and "字段名" in warnings[0], warnings  # 同一种原因只警告一次
    assert not any(piece in warnings[0] for piece in fragments(SECRET)), warnings[0]
    assert str(len(key)) in warnings[0] or str(len(secret_key)) in warnings[0], warnings[0]


def test_local_execution_records_the_texts_cut_at_the_limits_like_the_control_plane() -> None:
    result = run_node(long_texts)

    assert result.status == "success", result.error
    [action] = result.actions
    assert action.name == "名" * MAX_NAME_CHARS
    assert action.fields == {"键" * MAX_NAME_CHARS: "值" * MAX_VALUE_CHARS}
    assert action.reason == "因" * (MAX_REASON_CHARS - 1) + "…"
    summary = result.action_summary
    assert summary is not None
    for entry in [*summary.running, *summary.recent, *summary.recent_failed]:
        assert len(entry.name) <= MAX_NAME_CHARS
        assert all(len(k) <= MAX_NAME_CHARS for k in entry.fields)
        assert all(len(v) <= MAX_VALUE_CHARS for v in entry.fields.values())
        assert entry.reason is None or len(entry.reason) <= MAX_REASON_CHARS


def test_a_warning_about_a_short_name_still_quotes_it(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    handle = ctx.action.start("下单")
    handle.end()
    handle.end()

    [warning] = [e["message"] for e in only(events(), "log") if e["level"] == "warn"]
    assert "'下单'" in warning


def test_a_handle_is_ended_once_even_when_called_again(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    handle = ctx.action.start("下单")
    handle.end()
    handle.fail("晚了")
    handle.end()

    assert len(only(events(), "action_end")) == 1
    assert [e["message"] for e in only(events(), "log")] == [
        "动作 '下单' 已经结束，再次结束（或 note、fail）被忽略"
    ]


def test_the_summary_event_lists_names_running_recent_and_recent_failed(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    ctx.action.start("等回报", 订单=1)

    # 第一个动作开始时立即发出摘要。
    [summary] = only(events(), "action_summary")
    assert isinstance(summary["ts"], int) and isinstance(summary["mono"], int)
    [running] = summary["running"]
    assert without_times(summary) == {
        "type": "action_summary",
        "total": 1,
        "marks": 0,
        "reported": 1,
        "capped_ts": None,
        "capped_mono": None,
        "failed": 0,
        "names_complete": True,
        "unlisted": None,
        "names": [
            {
                "name": "等回报",
                "total": 1,
                "failed": 0,
                "reported": 1,
                "capped_ts": None,
                "capped_mono": None,
            }
        ],
        "running_complete": True,
        "lists_trimmed": False,
        "running": [
            {"id": 1, "parent": None, "depth": 0, "name": "等回报", "fields": {"订单": "1"}}
            | {"ts": running["ts"], "mono": running["mono"]}
        ],
        "recent": [],
        "recent_failed": [],
    }


def test_the_summary_counts_marks_apart_from_actions(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    with ctx.action("下单"):
        ctx.mark("收到第一笔成交")
    ctx.mark("收到第一笔成交")
    ctx.action.start("等回报")

    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == 4)
    assert only(events(), "action_summary")[-1]["marks"] == 2


def test_the_summary_keeps_at_most_50_running_the_shallowest_first(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    outer = ctx.action.start("最外层")
    for i in range(60):
        ctx.action.start("并发", parent=outer, 编号=i)
    ctx.action.start("很晚才开始的最外层")

    # 62 个正在做：最外层 2 个，加上层级浅的、开始早的 48 个；列表按 ID 排列。
    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == 62)
    running = only(events(), "action_summary")[-1]["running"]
    assert [r["id"] for r in running] == [*range(1, 50), 62]
    assert [r["depth"] for r in running][:2] == [0, 1] and running[-1]["depth"] == 0


def test_recent_keeps_20_and_recent_failed_5_newest_first(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    for i in range(30):
        handle = ctx.action.start("下单", 订单=i)
        if i % 2:
            handle.fail("拒单")
        else:
            handle.end()

    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == 30)
    final = only(events(), "action_summary")[-1]
    assert [r["fields"]["订单"] for r in final["recent"]] == [str(i) for i in range(29, 9, -1)]
    assert [r["fields"]["订单"] for r in final["recent_failed"]] == ["29", "27", "25", "23", "21"]
    assert {r["result"] for r in final["recent_failed"]} == {"failed"}
    assert final["names"][0]["failed"] == 15


def test_summaries_are_sent_at_most_once_a_second_and_a_late_change_still_arrives(
    tmp_path: Path,
) -> None:
    ctx, events = make_context(tmp_path)

    started = time.monotonic()
    count = 0
    while time.monotonic() - started < 1.5:
        with ctx.action("下单"):
            time.sleep(0.002)  # noqa: TID251 模拟每个动作做事的耗时
        count += 1
    elapsed = time.monotonic() - started

    # 第一个动作开始时发一份，之后每满一秒最多发一份。
    assert len(only(events(), "action_summary")) <= int(elapsed) + 1
    # 节点之后再没有动作，最后的变化也会在满一秒时发出，不会一直停在旧的状态。
    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == count)
    wait_for(lambda: only(events(), "action_summary")[-1]["running"] == [])
    assert len(only(events(), "action_summary")) <= int(time.monotonic() - started) + 1


def test_nothing_is_sent_until_an_action_or_mark_is_used(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    ctx.log.info("只有日志")

    assert [e["type"] for e in events()] == ["log"]
