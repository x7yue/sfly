"""`ctx.action` 与 `ctx.mark` 的上限（规格 #345 的 SDK 部分）。

名称、字段值、失败原因的上限由控制面执行，SDK 只在比上限多 `TRANSPORT_MARGIN_CHARS`
个字符处截断；超出以后只计数不再记明细的那两个上限（每种名称 5 万个、合计 10 万个）
也在这里，用真实的数字跑。
"""

from __future__ import annotations

from pathlib import Path

import pytest
from action_events import SECRET, make_context, only
from polling import wait_for

from sfly.actions import (
    MAX_NAME_CHARS,
    MAX_REASON_CHARS,
    MAX_SUMMARY_BYTES,
    MAX_SUMMARY_NAMES,
    MAX_VALUE_CHARS,
    TRANSPORT_MARGIN_CHARS,
)
from sfly.context import _dumps


def test_names_values_and_reasons_are_sent_past_their_limits_up_to_the_transport_limit(
    tmp_path: Path,
) -> None:
    ctx, events = make_context(tmp_path)
    name = "名" * (MAX_NAME_CHARS + 30)
    value = "值" * (MAX_VALUE_CHARS + 30)

    ctx.action.start(name, 内容=value).fail("因" * (MAX_REASON_CHARS + 30))

    [start] = only(events(), "action_start")
    [end] = only(events(), "action_end")
    # 超过上限的部分也发出去，由控制面先打码、再截到上限
    assert start["name"] == name
    assert start["fields"] == {"内容": value}
    assert end["reason"] == "因" * (MAX_REASON_CHARS + 30)
    # 比上限多出的余量用完才截断
    longest = "名" * (MAX_NAME_CHARS + TRANSPORT_MARGIN_CHARS + 50)
    ctx.action.start(longest, 内容="值" * (MAX_VALUE_CHARS + TRANSPORT_MARGIN_CHARS + 50)).end()
    [_, start2] = only(events(), "action_start")
    assert len(start2["name"]) == MAX_NAME_CHARS + TRANSPORT_MARGIN_CHARS
    assert len(start2["fields"]["内容"]) == MAX_VALUE_CHARS + TRANSPORT_MARGIN_CHARS


def test_a_secret_across_the_documented_limit_is_sent_whole(tmp_path: Path) -> None:
    """secret 值正好跨在名称、字段值、失败原因的上限处：整个值都在发出的文字里，
    控制面才认得出来。"""
    ctx, events = make_context(tmp_path)

    ctx.action.start(
        "n" * (MAX_NAME_CHARS - 10) + SECRET,
        内容="v" * (MAX_VALUE_CHARS - 10) + SECRET,
    ).fail("r" * (MAX_REASON_CHARS - 10) + SECRET)

    [start] = only(events(), "action_start")
    [end] = only(events(), "action_end")
    assert SECRET in start["name"] and SECRET in start["fields"]["内容"] and SECRET in end["reason"]


def test_names_that_differ_only_after_the_limit_are_counted_as_one_name(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)
    head = "接口" * (MAX_NAME_CHARS // 2)

    ctx.action.start(head + "A").end()
    ctx.action.start(head + "B").end()

    # 计数和每种名称的上限按名称的前 MAX_NAME_CHARS 个字符（和控制面一致）；
    # 摘要里写第一次出现的完整名称
    ctx.action.start("别的").end()
    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == 3)
    names = only(events(), "action_summary")[-1]["names"]
    assert [(n["name"], n["total"]) for n in names] == [(head + "A", 2), ("别的", 1)]
    assert len(only(events(), "action_start")) == 3


def test_the_summary_lists_only_the_first_1000_names_and_the_names_table_stops_growing(
    tmp_path: Path,
) -> None:
    """名称的种类不设上限的话，摘要（每秒一份）和 SDK 进程里记名称的表都随种类数一直涨（#694）：
    摘要只列前 MAX_SUMMARY_NAMES 种（和控制面存下的一致），记名称的表也不再增长；
    没列出的名称合在一起
    写成 `unlisted`，名称表不是全部（`names_complete` 为 false）。"""
    ctx, events = make_context(tmp_path)
    count = MAX_SUMMARY_NAMES + 1500
    tail = "名" * 50  # 名称不太长：名称表放得下 1000 种，停下来的是种类数
    for i in range(count):
        ctx.mark(f"{i:05d}-{tail}")

    # 记名称的表停在上限，不随种类数涨
    assert len(ctx.action._names) == MAX_SUMMARY_NAMES
    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == count)
    summary = only(events(), "action_summary")[-1]
    names = summary["names"]
    assert len(names) == MAX_SUMMARY_NAMES
    # 按第一次出现的先后：前 MAX_SUMMARY_NAMES 种
    assert names[0]["name"].startswith("00000-")
    assert names[-1]["name"].startswith(f"{MAX_SUMMARY_NAMES - 1:05d}-")
    assert all(n["total"] == 1 for n in names)
    # 合计、标记的个数、有明细的个数照常准确；每个标记都有明细（没有超过合计的上限）
    assert (summary["total"], summary["marks"], summary["reported"]) == (count, count, count)
    assert len(only(events(), "mark")) == count
    # 没列出的名称：个数、失败数、有明细的个数合在一起；名称表不是全部
    assert summary["names_complete"] is False
    assert summary["unlisted"] == {"total": 1500, "failed": 0, "reported": 1500}
    assert summary["failed"] == 0
    # 每一份摘要的大小都在字节预算以内
    assert all(
        len(_dumps(e).encode()) + 1 <= MAX_SUMMARY_BYTES for e in only(events(), "action_summary")
    )
    # 警告（名称超过文档里的上限的那一条不算）：第 101 种一次，第 1001 种一次，
    # 写明从这一种起不进名称表
    warnings = [
        e["message"] for e in only(events(), "log") if e["level"] == "warn" and "种" in e["message"]
    ]
    assert len(warnings) == 2, warnings
    assert "100" in warnings[0] and "字段" in warnings[0]
    assert str(MAX_SUMMARY_NAMES) in warnings[1] and "名称表" in warnings[1]


def test_a_summary_with_every_name_listed_says_so(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)
    ctx.action.start("甲").fail("拒单")
    ctx.action.flush()  # 第一份是动作开始时发的；失败的变化不满一秒，靠这里再发一次
    summary = only(events(), "action_summary")[-1]
    assert (summary["failed"], summary["names_complete"], summary["unlisted"]) == (1, True, None)
    assert (summary["running_complete"], summary["lists_trimmed"]) == (True, False)


def test_names_over_the_summary_cap_are_one_name_under_the_per_name_cap_and_failures_backfill(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """进不了名称表的名称共用一份计数，当作一种名称：同样受每种名称的上限，之后只计数；失败的动作
    照常补发明细（带 `late`），直到合计的上限（#726）。"""
    monkeypatch.setattr("sfly.actions.MAX_SUMMARY_NAMES", 3)
    monkeypatch.setattr("sfly.actions.MAX_PER_NAME", 2)
    ctx, events = make_context(tmp_path)

    for name in ("甲", "乙", "丙"):
        ctx.action.start(name).end()
    for _ in range(4):  # 在表里的名称：每种名称的上限（2 个）
        ctx.action.start("甲").end()
    for name in ("丁", "戊", "丁", "戊", "丁", "戊"):  # 不在表里的：合在一起也只上报 2 个
        ctx.action.start(name).end()
    ctx.action.start("己").fail("拒单")  # 超过上限之后失败：补发明细

    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == 14)
    summary = only(events(), "action_summary")[-1]
    assert [(n["name"], n["total"], n["reported"]) for n in summary["names"]] == [
        ("甲", 5, 2),
        ("乙", 1, 1),
        ("丙", 1, 1),
    ]
    assert summary["unlisted"] == {"total": 7, "failed": 1, "reported": 3}  # 2 个加上补发的 1 个
    assert summary["failed"] == 1 and summary["names_complete"] is False
    assert summary["reported"] == 3 + 2 + 1 + 1  # 表里 1+1+1，甲多的 1，没列出的 2 加补发的 1
    starts = only(events(), "action_start")
    assert [e["name"] for e in starts if e["name"] in ("丁", "戊", "己")] == ["丁", "戊", "己"]
    late = [e for e in starts if e.get("late")]
    assert [e["name"] for e in late] == ["己"]
    ends = only(events(), "action_end")
    assert ends[-1]["result"] == "failed" and ends[-1]["reason"] == "拒单"
    assert [r["name"] for r in summary["recent_failed"]] == ["己"]
    # 警告：没有列出的名称合在一起写一次，不指名称
    warnings = [e["message"] for e in only(events(), "log") if e["level"] == "warn"]
    shared = [w for w in warnings if "没有列出的名称" in w and "已上报 2 个" in w]
    assert len(shared) == 1, warnings
    assert not any("丁" in w or "戊" in w or "己" in w for w in warnings), warnings


def test_names_over_the_summary_cap_are_still_limited_by_the_total_cap(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """合计的上限照旧约束它们；只计数时的警告写的是合计，不是「某种名称超过每种名称的上限」。"""
    monkeypatch.setattr("sfly.actions.MAX_SUMMARY_NAMES", 2)
    monkeypatch.setattr("sfly.actions.MAX_PER_NAME", 100)
    monkeypatch.setattr("sfly.actions.MAX_TOTAL", 6)
    ctx, events = make_context(tmp_path)

    ctx.action.start("甲").end()
    ctx.action.start("乙").end()
    for _ in range(4):  # 丙起不在表里：到合计的上限（6）为止
        ctx.action.start("丙").end()
    ctx.action.start("丁").end()  # 合计已满：只计数
    ctx.action.start("己").fail("拒单")  # 失败的动作也只计数，不抛错

    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == 8)
    summary = only(events(), "action_summary")[-1]
    assert summary["reported"] == 6 and summary["capped_ts"] is not None
    assert [e["name"] for e in only(events(), "action_start")] == [
        "甲",
        "乙",
        "丙",
        "丙",
        "丙",
        "丙",
    ]
    assert summary["unlisted"] == {"total": 6, "failed": 1, "reported": 4}
    assert [r["name"] for r in summary["recent_failed"]] == ["己"]
    warnings = [e["message"] for e in only(events(), "log") if e["level"] == "warn"]
    assert sum("已上报 6 个" in w for w in warnings) == 1, warnings  # 合计的上限：整个任务一次
    assert not any("没有列出的名称" in w and "已上报 100 个" in w for w in warnings), warnings


def test_the_failed_total_counts_failures_of_names_that_are_not_in_the_table(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """控制台的失败数用 `failed`：只数名称表里各项会少算没进表的名称的失败（#726）。"""
    monkeypatch.setattr("sfly.actions.MAX_SUMMARY_NAMES", 2)
    ctx, events = make_context(tmp_path)
    ctx.action.start("甲").fail("一")
    ctx.action.start("乙").end()
    for name in ("丙", "丁", "丙"):  # 没进表
        ctx.action.start(name).fail("二")

    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == 5)
    summary = only(events(), "action_summary")[-1]
    assert [n["failed"] for n in summary["names"]] == [1, 0]  # 表里的只有 1 个
    assert summary["unlisted"]["failed"] == 3
    assert summary["failed"] == 4  # 全部名称合计
    assert len(summary["recent_failed"]) == 4


# ---- 上限（用真实的数字：每种名称 5 万个，合计 10 万个）----


def test_after_50000_of_a_name_only_counts_but_failures_still_get_a_detail(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    for _ in range(50_000):
        ctx.action.start("下单").end()
    assert len(only(events(), "action_start")) == 50_000
    ctx.action.start("下单").end()
    ctx.action.start("下单").end()
    late_failure = ctx.action.start("下单", 订单="late")
    late_failure.fail("拒单")
    ctx.action.start("别的名称").end()

    starts = only(events(), "action_start")
    ends = only(events(), "action_end")
    # 第 50001、50002 个动作成功了，没有任何明细；失败的补上了开始和结束；别的名称不受影响。
    assert [e["name"] for e in starts[-2:]] == ["下单", "别的名称"]
    assert [e["id"] for e in starts[-2:]] == [50_003, 50_004]
    assert starts[-2]["fields"] == {"订单": "late"}
    # 只有补发的开始带 late：读取方据此知道这个动作超过了每种名称的上限、是失败的。
    assert [e["id"] for e in starts if e.get("late")] == [50_003]
    assert starts[-2]["late"] is True and "late" not in starts[-1] and "late" not in starts[0]
    assert [(e["id"], e["result"], e["reason"]) for e in ends[-2:]] == [
        (50_003, "failed", "拒单"),
        (50_004, "success", None),
    ]
    assert len(starts) == 50_002 and len(ends) == 50_002
    # 补发的开始带着动作真正开始的时刻，早于结束。
    assert starts[-2]["mono"] <= ends[-2]["mono"]
    warnings = [e["message"] for e in only(events(), "log")]
    assert len(warnings) == 1 and "'下单'" in warnings[0] and "50000" in warnings[0]
    assert "指标" in warnings[0]

    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == 50_004)
    summary = only(events(), "action_summary")[-1]
    by_name_ = {n["name"]: n for n in summary["names"]}
    assert (by_name_["下单"]["total"], by_name_["下单"]["failed"]) == (50_003, 1)
    # 已上报的明细包括补发的那一个：只计数的动作是 total 减 reported，即 2 个。
    assert by_name_["下单"]["reported"] == 50_001
    assert by_name_["别的名称"]["reported"] == 1
    assert by_name_["下单"]["capped_ts"] is not None and by_name_["下单"]["capped_mono"] is not None
    assert by_name_["别的名称"]["capped_ts"] is None
    assert (summary["reported"], summary["capped_ts"]) == (50_002, None)
    assert sum(n["reported"] for n in summary["names"]) == summary["reported"]
    # 超过上限的动作也在最近的动作里，失败的在最近失败里。
    assert summary["recent"][0]["name"] == "别的名称"
    assert [r["fields"] for r in summary["recent_failed"]] == [{"订单": "late"}]


def test_the_per_name_cap_warning_for_marks_says_mark_and_has_no_failure_backfill(
    tmp_path: Path,
) -> None:
    ctx, events = make_context(tmp_path)

    for _ in range(50_001):
        ctx.mark("收到成交")

    assert len(only(events(), "mark")) == 50_000
    warnings = [e["message"] for e in only(events(), "log")]
    assert len(warnings) == 1, warnings
    assert "'收到成交'" in warnings[0] and "50000" in warnings[0]
    assert "标记" in warnings[0] and "按批记录标记" in warnings[0]
    assert "动作" not in warnings[0] and "失败" not in warnings[0], warnings[0]


def test_after_100000_in_all_nothing_more_is_reported_not_even_failures(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    for _ in range(50_000):
        ctx.action.start("甲").end()
    for _ in range(49_999):
        ctx.action.start("乙").end()
    assert len(only(events(), "action_start")) == 99_999
    # 甲已经超过每种名称的上限：失败的补上明细，直到合计 10 万个，这是最后一个。
    ctx.action.start("甲").fail("补上了")
    assert len(only(events(), "action_start")) == 100_000
    ctx.action.start("甲").fail("合计到了，不再补")
    ctx.action.start("丙").end()
    ctx.action.start("丙").fail("新的名称也不再上报")
    ctx.mark("丁")

    starts = only(events(), "action_start", "mark")
    assert len(starts) == 100_000
    assert [e["type"] for e in only(events(), "action_end")[-1:]] == ["action_end"]
    assert only(events(), "action_end")[-1]["reason"] == "补上了"
    warnings = [e["message"] for e in only(events(), "log")]
    assert len(warnings) == 2, warnings
    assert "'甲'" in warnings[0] and "50000" in warnings[0]
    assert "100000" in warnings[1] and "指标" in warnings[1]

    wait_for(lambda: only(events(), "action_summary")[-1]["total"] == 100_004)
    summary = only(events(), "action_summary")[-1]
    assert (summary["total"], summary["reported"]) == (100_004, 100_000)
    assert summary["capped_ts"] is not None and summary["capped_mono"] is not None
    by_name_ = {n["name"]: n for n in summary["names"]}
    assert (by_name_["甲"]["total"], by_name_["甲"]["failed"]) == (50_002, 2)
    assert (by_name_["丙"]["total"], by_name_["丙"]["failed"]) == (2, 1)
    assert [by_name_[name]["reported"] for name in ("甲", "乙", "丙", "丁")] == [
        50_001,
        49_999,
        0,
        0,
    ]
    assert sum(n["reported"] for n in summary["names"]) == summary["reported"]
    assert by_name_["丙"]["capped_ts"] is not None
    assert by_name_["乙"]["capped_ts"] is None
    assert [r["reason"] for r in summary["recent_failed"]] == [
        "新的名称也不再上报",
        "合计到了，不再补",
        "补上了",
    ]


def test_the_total_cap_warning_names_both_actions_and_marks_whichever_hits_it(
    tmp_path: Path,
) -> None:
    ctx, events = make_context(tmp_path)

    for _ in range(50_000):
        ctx.action.start("甲").end()
    for _ in range(49_999):
        ctx.mark("乙")
    ctx.mark("丙")
    assert len(only(events(), "action_start", "mark")) == 100_000
    assert only(events(), "log") == []

    ctx.mark("丁")
    ctx.action.start("戊").end()
    ctx.mark("己")

    assert len(only(events(), "action_start", "mark")) == 100_000
    warnings = [e["message"] for e in only(events(), "log")]
    assert len(warnings) == 1, warnings
    assert "100000" in warnings[0] and "标记" in warnings[0] and "动作" in warnings[0]
    assert "按批记录动作和标记" in warnings[0] and "指标" in warnings[0]


def test_a_failure_whose_detail_the_total_cap_drops_after_a_late_one_still_warns(
    tmp_path: Path,
) -> None:
    ctx, events = make_context(tmp_path)

    for _ in range(50_000):
        ctx.action.start("甲").end()
    for _ in range(49_999):
        ctx.action.start("乙").end()
    # 这两个甲开始时合计还差一个才到 10 万，但甲已经超过每种名称的上限，所以都没有上报开始。
    first = ctx.action.start("甲", 序号=1)
    second = ctx.action.start("甲", 序号=2)
    assert len(only(events(), "action_start")) == 99_999
    assert len(only(events(), "log")) == 1

    first.fail("补上明细，合计正好 10 万")
    assert [e["fields"] for e in only(events(), "action_start")[-1:]] == [{"序号": "1"}]
    assert len(only(events(), "action_start")) == 100_000
    second.fail("明细被丢弃")

    assert len(only(events(), "action_start")) == 100_000
    warnings = [e["message"] for e in only(events(), "log")]
    assert len(warnings) == 2, warnings
    assert "'甲'" in warnings[0] and "50000" in warnings[0]
    assert "100000" in warnings[1] and "指标" in warnings[1]

    # 失败的动作都在最近失败里，丢弃明细的也在；等两个都失败以后的那一份摘要。
    wait_for(lambda: len(only(events(), "action_summary")[-1]["recent_failed"]) == 2)
    summary = only(events(), "action_summary")[-1]
    assert [r["reason"] for r in summary["recent_failed"]] == [
        "明细被丢弃",
        "补上明细，合计正好 10 万",
    ]
    assert (summary["total"], summary["reported"]) == (100_001, 100_000)
    assert summary["capped_ts"] is not None and summary["capped_mono"] is not None
