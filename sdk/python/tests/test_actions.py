"""`ctx.action` 与 `ctx.mark`：结果、嵌套与父动作、校验和警告（规格 #345 的 SDK 部分）。

通过 `sfly.testing.run_node` 看节点记录下来的 `Execution.actions`：结束的状态、
取消与节点退出时还没结束的动作、嵌套与显式父动作、标记与 `note`，
以及名称、父动作、字段这些参数出错或越过上限时的警告。节点定义在 `action_nodes.py`。

事件的格式与时间、摘要、超出上限以后的行为在 `test_actions_events.py`、
`test_actions_summary.py`、`test_actions_limits.py`。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from action_events import make_context, only
from action_nodes import (
    annotate,
    concurrency,
    ended_twice,
    fail_then_wait,
    invalid_name,
    invalid_parent,
    leave_unfinished,
    many_names,
    nesting,
    outcomes,
    outlived,
    truncation,
    wait_in_action,
)

from sfly.testing import ActionRecord, Execution, run_node


def by_name(result: Execution) -> dict[str, ActionRecord]:
    """按名称取记录（用例里每个名称只出现一次）。"""
    names = [a.name for a in result.actions]
    assert len(names) == len(set(names)), names
    return {a.name: a for a in result.actions}


def warnings_of(result: Execution) -> list[str]:
    return [line.message for line in result.logs if line.level == "warn" and line.source == "sdk"]


# ---- 结果 ----


def test_actions_end_with_success_failure_or_the_exception_they_leave_with() -> None:
    result = run_node(outcomes)

    assert result.status == "success", result.error
    assert [a.name for a in result.actions] == [
        "成功",
        "业务失败",
        "抛异常",
        "无消息的异常",
        "手动成功",
        "手动失败",
    ]
    assert [(a.result, a.reason) for a in result.actions] == [
        ("success", None),
        ("failed", "拒单：余额不足"),
        ("failed", "ValueError: 价格不能为负"),
        ("failed", "KeyError"),
        ("success", None),
        ("failed", "网关超时"),
    ]
    assert all(a.kind == "action" and a.duration_ms is not None for a in result.actions)
    assert by_name(result)["成功"].fields == {"订单": "1001"}
    # fail() 不抛异常，动作也不因此结束；异常离开 with 以后照常往外抛，节点自己接住了它。
    messages = [line.message for line in result.logs if line.source == "sdk"]
    assert messages == ["fail 之后动作还在进行", "异常照常往外抛"]


def test_cancelled_leaves_an_action_unfinished_but_not_a_failure() -> None:
    result = run_node(
        wait_in_action,
        cancel_when=lambda partial: any(a.name == "等待回报" for a in partial.actions),
    )

    assert result.status == "cancelled"
    [action] = result.actions
    assert (action.name, action.result, action.reason) == ("等待回报", "unfinished", None)
    assert action.duration_ms is not None


def test_an_action_that_already_failed_stays_failed_when_cancelled() -> None:
    result = run_node(
        fail_then_wait,
        cancel_when=lambda partial: any(a.name == "先失败再取消" for a in partial.actions),
    )

    assert result.status == "cancelled"
    [action] = result.actions
    assert (action.result, action.reason) == ("failed", "已经拒单")


def test_actions_still_running_when_the_node_ends_are_unfinished() -> None:
    result = run_node(leave_unfinished)

    assert result.status == "success", result.error
    assert [(a.name, a.result) for a in result.actions] == [
        ("从不结束", "unfinished"),
        ("正常结束", "success"),
    ]
    never = by_name(result)["从不结束"]
    assert never.duration_ms is not None and never.duration_ms >= 0
    # 任务结束，摘要里没有正在做的动作了；没有摘要之外的日志混进来。
    assert result.action_summary is not None
    assert result.action_summary.running == []


# ---- 嵌套、父动作、标记、note ----


def test_nested_actions_marks_and_explicit_parents() -> None:
    result = run_node(nesting)

    assert result.status == "success", result.error
    named = by_name(result)

    def parent_of(name: str) -> tuple[str | None, int]:
        record = named[name]
        parent = next((a.name for a in result.actions if a.id == record.parent), None)
        return parent, record.depth

    assert parent_of("外层") == (None, 0)
    assert parent_of("中层") == ("外层", 1)
    assert parent_of("内层") == ("中层", 2)
    assert parent_of("深处的标记") == ("内层", 3)
    # start() 在 with 里开始的动作，父动作是最内层的 with 动作；它自己不会成为后面动作的父动作。
    assert parent_of("手动开始") == ("中层", 2)
    assert parent_of("中层的另一个孩子") == ("中层", 2)
    assert parent_of("挂在句柄下") == ("手动开始", 3)
    # 内层已经结束，仍然可以用 parent= 把标记挂在它下面。
    assert parent_of("挂在内层下") == ("内层", 3)
    assert parent_of("外层的标记") == ("外层", 1)
    assert parent_of("第二个最外层") == (None, 0)
    assert named["深处的标记"].kind == "mark"
    assert (named["深处的标记"].result, named["深处的标记"].duration_ms) == (None, None)
    # 动作和标记共用一个 ID 序列。
    assert [a.id for a in result.actions] == list(range(1, len(result.actions) + 1))


def test_asyncio_tasks_nest_automatically_and_new_threads_start_at_the_top() -> None:
    result = run_node(concurrency)

    assert result.status == "success", result.error
    by_id = {a.id: a for a in result.actions}

    def parent_name(record: ActionRecord) -> str | None:
        return by_id[record.parent].name if record.parent is not None else None

    orders = [a for a in result.actions if a.name == "下单"]
    checks = [a for a in result.actions if a.name == "风控"]
    assert sorted(a.fields["编号"] for a in orders) == ["1", "2"]
    # 两个并发的 asyncio 任务各自嵌套、互不串。
    assert {parent_name(a) for a in orders} == {"并发下单"}
    for check in checks:
        assert by_id[check.parent or 0].fields["编号"] == check.fields["编号"]
    named = by_name_unique(result, ["并发下单", "保持", "线程里没有指定父动作", "线程里"])
    assert named["并发下单"].parent is None
    # 新线程从最外层开始，即使它是在 with 里启动的；parent= 能挂回去。
    assert named["线程里没有指定父动作"].parent is None
    assert named["线程里"].parent is None
    assert named["线程里"].fields == {"线程": "t"}
    [attached] = [a for a in result.actions if a.name == "线程里指定了父动作"]
    assert attached.parent == named["保持"].id and attached.depth == 1


def test_a_task_that_outlives_its_with_does_not_nest_under_the_ended_action() -> None:
    result = run_node(outlived)

    assert result.status == "success", result.error
    named = by_name(result)
    # with 里起的任务复制了上下文：内层结束之后开始的动作挂到还没结束的外层下，
    # 外层也结束之后就在最外层。
    assert named["内层结束之后"].parent == named["外层"].id
    assert named["内层结束之后"].depth == 1
    assert named["外层结束之后"].parent is None
    assert named["外层结束之后"].depth == 0


def by_name_unique(result: Execution, names: list[str]) -> dict[str, ActionRecord]:
    return {a.name: a for a in result.actions if a.name in names}


def test_note_adds_fields_and_overrides_the_same_key() -> None:
    result = run_node(annotate)

    assert result.status == "success", result.error
    named = by_name(result)
    assert named["下单"].fields == {"订单": "1001", "价格": "10.5", "回报": "已成交"}
    assert named["手动"].fields == {"甲": "1", "乙": "2"}
    # 字段值一律是字符串。
    assert named["标记"].fields == {"数量": "3", "比例": "0.5", "备注": "None"}


# ---- 校验 ----


@pytest.mark.parametrize("how", ["action", "start", "mark"])
@pytest.mark.parametrize(
    ("name", "error"),
    [("", "ValueError"), ("   ", "ValueError"), (7, "TypeError"), (None, "TypeError")],
)
def test_an_empty_or_non_string_name_fails_the_call_immediately(
    how: str, name: object, error: str
) -> None:
    result = run_node(invalid_name, {"how": how, "name": name})

    assert result.status == "failed"
    assert result.error is not None and result.error.type == error
    assert result.actions == []
    # 节点自己的日志只有调用之前的那一行；执行器在失败时另写的一行出错位置（#471）不算。
    own = [line.message for line in result.logs if line.source == "sdk"]
    assert [m for m in own if not m.startswith("出错位置：")] == ["调用之前"]


def test_a_parent_that_is_not_an_action_is_a_type_error() -> None:
    result = run_node(invalid_parent)

    assert result.status == "failed"
    assert result.error is not None and result.error.type == "TypeError"


def test_a_parent_from_another_context_or_not_started_is_a_value_error(tmp_path: Path) -> None:
    ctx, _ = make_context(tmp_path)
    (tmp_path / "other").mkdir()
    other, _ = make_context(tmp_path / "other")
    foreign = other.action.start("别处的动作")

    with pytest.raises(ValueError, match="另一个"):
        ctx.mark("标记", parent=foreign)
    with pytest.raises(ValueError, match="还没有开始"):
        ctx.mark("标记", parent=ctx.action("没有进入"))


def test_overlong_names_extra_fields_and_long_values_are_cut_with_one_warning_each() -> None:
    result = run_node(truncation)

    assert result.status == "success", result.error
    first, second, marker = result.actions
    assert first.name == second.name == "名" * 64
    # 前 8 个字段留下，多出的丢弃；值超过 256 个字符的截断。
    assert list(first.fields) == ["内容", *[f"字段{i}" for i in range(7)]]
    assert first.fields["内容"] == "长" * 256
    assert marker.name == "长" * 64 and marker.fields == {"长值": "值" * 256}
    # 做了两次、又有标记，每种原因仍然只警告一次。
    warnings = warnings_of(result)
    assert len(warnings) == 3, warnings
    assert "动作的名称" in warnings[0] and "64" in warnings[0]
    assert "动作的字段值" in warnings[1] and "256" in warnings[1]
    assert "动作的字段" in warnings[2] and "超过 8 个" in warnings[2]


def test_warnings_about_a_mark_say_mark_and_not_action(tmp_path: Path) -> None:
    ctx, events = make_context(tmp_path)

    many: dict[str, Any] = {f"字段{i}": i for i in range(9)}
    ctx.mark("长" * 65, 长值="值" * 257, **many)

    warnings = [e["message"] for e in only(events(), "log")]
    assert len(warnings) == 3, warnings
    assert "标记的名称" in warnings[0] and "64" in warnings[0]
    assert "标记的字段值" in warnings[1] and "256" in warnings[1]
    assert "标记的字段" in warnings[2] and "超过 8 个" in warnings[2]
    assert not any("动作" in warning for warning in warnings), warnings


def test_ending_a_handle_twice_is_ignored_with_one_warning() -> None:
    result = run_node(ended_twice)

    assert result.status == "success", result.error
    named = by_name(result)
    assert (named["重复结束"].result, named["重复结束"].reason) == ("success", None)
    assert (named["with 里的动作"].result, named["with 里的动作"].reason) == ("success", None)
    warnings = warnings_of(result)
    # 每个动作一条：前一个动作被多次调用，仍然只有一条。
    assert len(warnings) == 2, warnings
    assert "重复结束" in warnings[0] and "已经结束" in warnings[0]
    assert "with 里的动作" in warnings[1]


@pytest.mark.parametrize(("count", "warned"), [(100, False), (101, True), (150, True)])
def test_more_than_100_distinct_names_warns_once_and_suggests_fields(
    count: int, warned: bool
) -> None:
    result = run_node(many_names, {"count": count})

    assert result.status == "success", result.error
    assert len(result.actions) == count
    warnings = warnings_of(result)
    if warned:
        assert len(warnings) == 1, warnings
        # 这里记的都是标记：名称种数是动作和标记合计的。
        assert "动作和标记的名称" in warnings[0] and "100" in warnings[0] and "字段" in warnings[0]
    else:
        assert warnings == []
