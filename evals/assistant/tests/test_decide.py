"""对照实验的判定：照事先定下的三条标准算。"""

from typing import Any

from aeval.decide import decide


def session(
    arm: str, task: str, passed: bool, turns: int, failure: str | None = None
) -> dict[str, Any]:
    return {
        "model": "m",
        "arm": arm,
        "task": task,
        "grade": {"passed": passed},
        "driver": {"turns": turns},
        "failure": {"primary": failure} if failure else None,
    }


def test_within_all_three_limits_is_not_worse() -> None:
    records = [session("a", "write", True, 10)] * 5 + [session("p", "write", True, 12)] * 4
    records += [session("p", "write", False, 13, "超时")]
    result = decide(records, "m")
    assert result["verdict"] == "平台臂没有明显变差"


def test_too_many_turns_is_worse() -> None:
    records = [session("a", "write", True, 10)] * 5 + [session("p", "write", True, 14)] * 5
    result = decide(records, "m")
    assert result["criteria"]["轮数的中位数不超过臂 A 的 1.3 倍"] is False
    assert result["verdict"].startswith("平台臂明显变差")


def test_failure_type_only_in_the_platform_arm_twice_is_worse() -> None:
    records = [session("a", "write", True, 10)] * 5
    records += [session("p", "write", True, 10)] * 3 + [
        session("p", "write", False, 10, "超时")
    ] * 2
    result = decide(records, "m")
    assert result["only_in_remote"] == {"超时": 2}
    assert result["verdict"].startswith("平台臂明显变差")


def test_unbalanced_arms_give_no_verdict() -> None:
    records = [session("a", "write", True, 10)] * 3 + [session("p", "write", True, 10)] * 2
    assert decide(records, "m")["verdict"] is None


def test_tasks_outside_the_plan_that_only_one_arm_has_are_ignored() -> None:
    # 计划之外的题（例如只在第一轮跑过的）只有一臂有会话：不比。
    records = [session("a", "write", True, 10)] * 3 + [session("a", "extra", False, 10)] * 3
    records += [session("p", "write", True, 10)] * 3
    result = decide(records, "m")
    assert result["tasks"] == ["write"]
    assert result["passed"] == {"a": 3, "p": 3}
    # 两臂都有的计划之外的题照常比。
    both = [*records, *[session("p", "extra", False, 10)] * 3]
    assert decide(both, "m")["tasks"] == ["extra", "write"]


def test_a_planned_task_the_platform_arm_never_ran_is_missing_samples_not_ignored() -> None:
    # 计划内的共同题：平台臂整道题没有会话，不能因此把臂 A 的这道题一并排除而判成立。
    common = ("write", "fix", "orchestrate")
    full = [session(arm, t, True, 10) for arm in ("a", "p") for t in common for _ in range(5)]
    assert decide(full, "m")["verdict"] == "平台臂没有明显变差"
    without_p_fix = [r for r in full if not (r["arm"] == "p" and r["task"] == "fix")]
    result = decide(without_p_fix, "m")
    assert result["balanced"] is False and result["verdict"] is None
    assert "fix" in result["tasks"]
    # 臂 A 整道题没有、或各少一条，同样不成立。
    without_a_fix = [r for r in full if not (r["arm"] == "a" and r["task"] == "fix")]
    assert decide(without_a_fix, "m")["verdict"] is None
    one_short = [r for r in full if r is not next(x for x in full if x["task"] == "fix")]
    assert decide(one_short, "m")["verdict"] is None


def test_the_compared_tasks_are_the_planned_ones_without_the_platform_only_ones() -> None:
    from aeval.cli import ROUND_TASKS
    from aeval.decide import COMPARED_TASKS
    from aeval.tasks.registry import TASKS

    assert list(COMPARED_TASKS) == [t for t in ROUND_TASKS if not TASKS[t].platform_only]


def test_the_decision_says_which_tasks_were_left_out_of_the_comparison() -> None:
    from aeval.decide import render_decision

    common = ("write", "fix", "orchestrate")
    records = [session(arm, t, True, 10) for arm in ("a", "p") for t in common for _ in range(5)]
    records += [session("p", "cross", True, 10) for _ in range(5)]
    result = decide(records, "m")
    assert result["excluded"] == [{"task": "cross", "reason": "platform_only"}]
    text = render_decision(result)
    assert "没进对照的题" in text
    assert "「跨机器」（cross）：只在平台臂上跑，臂 A 跳过它" in text
    assert "（题目：fix、orchestrate、write）" in text
    # 没有只平台臂的题时不写这一句。
    plain = render_decision(decide([r for r in records if r["task"] != "cross"], "m"))
    assert "没进对照的题" not in plain


def test_platform_only_tasks_stay_in_the_summary_but_out_of_the_comparison() -> None:
    # 默认 campaign：三道共同题每臂各 5 次，再加只在平台臂上跑的 cross 5 次（#1126）。
    common = ("write", "fix", "orchestrate")
    records = [session("a", t, True, 10) for t in common for _ in range(5)]
    records += [session("p", t, True, 10) for t in common for _ in range(5)]
    records += [session("p", "cross", True, 10) for _ in range(5)]
    result = decide(records, "m")
    assert result["balanced"] is True
    assert result["tasks"] == sorted(common)
    assert result["verdict"] == "平台臂没有明显变差"
    assert result["enough_samples"] is True
    # 只平台臂跑的题不进两臂的计数和通过数。
    assert "cross" not in result["sessions"]["p"]
    assert result["passed"] == {"a": 15, "p": 15}


def test_a_common_task_missing_samples_still_gives_no_verdict_next_to_platform_only_tasks() -> None:
    records = [session("a", "write", True, 10) for _ in range(4)]
    records += [session("p", "write", True, 10) for _ in range(5)]
    records += [session("p", "cross", True, 10) for _ in range(5)]
    result = decide(records, "m")
    assert result["balanced"] is False
    assert result["verdict"] is None


def test_a_non_platform_only_task_the_a_arm_never_ran_is_not_balanced() -> None:
    # 臂 A 一次都没跑 fix（不是只在平台臂上跑的题）：缺样本，不能悄悄略过。
    records = [session("a", "write", True, 10) for _ in range(5)]
    records += [session("p", "write", True, 10) for _ in range(5)]
    records += [session("p", "fix", True, 10) for _ in range(5)]
    assert decide(records, "m")["verdict"] is None


def test_exactly_one_fewer_pass_still_satisfies_criterion_one() -> None:
    records = [session("a", "write", True, 10)] * 5
    records += [session("p", "write", True, 10)] * 4 + [session("p", "write", False, 10, "其他")]
    assert decide(records, "m")["criteria"]["通过的题数比臂 A 少不超过 1 题"] is True


def test_two_fewer_passes_breaks_criterion_one() -> None:
    records = [session("a", "write", True, 10)] * 5
    records += [session("p", "write", True, 10)] * 3 + [session("p", "write", False, 10)] * 2
    assert decide(records, "m")["criteria"]["通过的题数比臂 A 少不超过 1 题"] is False


def test_exactly_one_point_three_times_the_turns_still_satisfies_criterion_two() -> None:
    records = [session("a", "write", True, 10)] * 5 + [session("p", "write", True, 13)] * 5
    assert decide(records, "m")["criteria"]["轮数的中位数不超过臂 A 的 1.3 倍"] is True
    records = [session("a", "write", True, 10)] * 5 + [session("p", "write", True, 14)] * 5
    assert decide(records, "m")["criteria"]["轮数的中位数不超过臂 A 的 1.3 倍"] is False


def test_turn_ratio_is_exact_with_half_medians() -> None:
    from aeval.decide import turns_within

    assert turns_within(13, 10) is True
    assert turns_within(13.5, 10.5) is True  # 13.5 <= 13.65
    assert turns_within(6.5, 5) is True  # 恰好 1.3 倍
    assert turns_within(7, 5) is False


def test_exactly_two_failures_only_in_the_platform_arm_count_and_one_does_not() -> None:
    records = [session("a", "write", True, 10)] * 5
    records += [session("p", "write", True, 10)] * 4 + [session("p", "write", False, 10, "超时")]
    assert decide(records, "m")["criteria"]["没有只在平台臂出现两次以上的失败类型"] is True


def test_invalid_sessions_are_counted_but_not_judged() -> None:
    from aeval.decide import render_decision

    records = [session("a", "write", True, 10)] * 5 + [session("p", "write", True, 10)] * 5
    voided = {**session("p", "write", False, 1), "invalid": True}
    result = decide([*records, voided, voided, voided], "m")
    assert result["invalid"] == {"a": 0, "p": 3}
    assert result["passed"]["p"] == 5
    assert "相差悬殊" in render_decision(result)
    assert "样本不足" in render_decision(result)


def test_platform_arm_is_compared_with_arm_a_by_the_same_three_criteria() -> None:
    from aeval.decide import render_decision

    records = [session("a", "write", True, 10)] * 3 + [session("p", "write", True, 13)] * 3
    result = decide(records, "m", "p")
    assert result["passed"] == {"a": 3, "p": 3}
    assert result["criteria"] == {
        "通过的题数比臂 A 少不超过 1 题": True,
        "轮数的中位数不超过臂 A 的 1.3 倍": True,
        "没有只在平台臂出现两次以上的失败类型": True,
    }
    assert result["verdict"] == "平台臂没有明显变差"
    text = render_decision(result)
    assert "臂 A 对平台臂" in text and "| | 臂 A（本地） | 平台臂 |" in text
    records += [session("p", "write", False, 10, "超时")] * 2
    records += [session("a", "write", True, 10)] * 2
    assert decide(records, "m", "p")["verdict"].startswith("平台臂明显变差")
    # 以前结果目录里臂 B 的会话不算进平台臂的判定。
    assert decide(records + [session("b", "write", False, 99)], "m", "p") == decide(
        records, "m", "p"
    )


def test_platform_faults_count_only_failures_whose_primary_class_is_a_platform_fault() -> None:
    from aeval.decide import render_decision

    records = [session("a", "write", True, 10)] * 5
    records += [session("p", "write", False, 10, "平台故障")] * 2
    records += [session("p", "write", False, 10, "超时"), session("p", "write", False, 10, "其他")]
    records += [session("p", "write", True, 10)]
    result = decide(records, "m", "p")
    assert result["platform_faults"] == 2
    assert "有 2 次是平台故障" in render_decision(result)


LIMITS = {"max_turns": 40, "max_seconds": 1200.0}


def limited(arm: str, limits: dict[str, Any] | None = None) -> dict[str, Any]:
    record = session(arm, "write", True, 10)
    return {**record, "driver": {**record["driver"], **({"limits": limits} if limits else {})}}


def test_a_session_without_recorded_limits_does_not_make_the_verdict_a_reference_only() -> None:
    from aeval.decide import render_decision

    # 臂 A 的一次会话被宿主机超时结束、没写 driver.json，记录里没有上限。
    records = [limited("a", LIMITS)] * 4 + [limited("a")] + [limited("p", LIMITS)] * 5
    result = decide(records, "m", "p")
    assert result["limits_match"] is True
    verdict = next(x for x in render_decision(result).splitlines() if "按事先定下的标准" in x)
    assert "只作参考" not in verdict


def test_unclassified_sessions_are_void_and_make_the_verdict_a_reference_only() -> None:
    from aeval.decide import render_decision

    records = [limited("a", LIMITS)] * 3 + [limited("p", LIMITS)] * 3
    odd = {**limited("p", LIMITS), "invalid": True, "failure": {"primary": "未归类"}}
    voided = {**limited("p", LIMITS), "invalid": True, "failure": {"primary": "环境故障"}}
    result = decide([*records, odd, voided], "m", "p")
    assert result["unclassified"] == 1 and result["passed"]["p"] == 3
    verdict = next(x for x in render_decision(result).splitlines() if "按事先定下的标准" in x)
    assert "只作参考" in verdict and "平台臂有 1 次会话未归类" in verdict
    plain = render_decision(decide(records, "m", "p"))
    assert "只作参考" not in next(x for x in plain.splitlines() if "按事先定下的标准" in x)


def test_the_three_tasks_both_arms_run_five_times_each_are_enough() -> None:
    # 跨机器（#795）、常驻只在平台臂上跑：两臂的对照是写、修、编排三道题。
    tasks = ("write", "fix", "orchestrate")
    records = [session(arm, t, True, 10) for t in tasks for arm in ("a", "p") for _ in range(5)]
    assert decide(records, "m")["enough_samples"]
    two = [r for r in records if r["task"] != "orchestrate"]
    assert not decide(two, "m")["enough_samples"]


def invalidated(records: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{**r, "invalid": True} for r in records]


def samples(arm: str, task: str, count: int = 5) -> list[dict[str, Any]]:
    return [session(arm, task, True, 10) for _ in range(count)]


def test_a_planned_task_with_no_valid_session_in_either_arm_gives_no_verdict() -> None:
    # write、orchestrate 每臂 5 次有效；臂 A 的 5 条 fix 都作废、平台臂没有 fix，另有 p 的 cross：
    # 两臂的有效计数里都没有 fix，不能因此判样本充足、通过（#823 第 5 轮）。交换两臂同样。
    base = [*samples("a", "write"), *samples("p", "write")]
    base += [*samples("a", "orchestrate"), *samples("p", "orchestrate")]
    base += samples("p", "cross")
    for arm, other in (("a", "p"), ("p", "a")):
        records = [*base, *invalidated(samples(arm, "fix"))]
        result = decide(records, "m")
        assert result["balanced"] is False, (arm, other)
        assert result["enough_samples"] is False
        assert result["verdict"] is None
        assert "fix" in result["tasks"]


def test_a_planned_task_whose_sessions_are_all_invalid_in_one_arm_gives_no_verdict() -> None:
    common = ("write", "fix", "orchestrate")
    full = [r for arm in ("a", "p") for t in common for r in samples(arm, t)]
    assert decide(full, "m")["verdict"] == "平台臂没有明显变差"
    for arm in ("a", "p"):
        records = [r for r in full if not (r["arm"] == arm and r["task"] == "fix")]
        records += invalidated(samples(arm, "fix"))
        result = decide(records, "m")
        assert result["verdict"] is None and result["enough_samples"] is False, arm


def test_a_planned_task_never_run_in_either_arm_is_reference_only_not_a_blocker() -> None:
    # 整道题两臂都没有任何记录（没跑过）：不是缺样本的对照，只是样本不足、只作参考（原来的约定）。
    records = [r for arm in ("a", "p") for t in ("write", "fix") for r in samples(arm, t)]
    result = decide(records, "m")
    assert result["balanced"] is True and result["enough_samples"] is False
    assert result["verdict"] is not None


def test_valid_counts_must_be_equal_and_nonzero_for_every_compared_task() -> None:
    common = ("write", "fix", "orchestrate")
    full = [r for arm in ("a", "p") for t in common for r in samples(arm, t)]
    result = decide(full, "m")
    assert result["balanced"] and result["enough_samples"]
    # 一条作废：两臂的有效数不等。
    short = [r for r in full]
    short[0] = {**short[0], "invalid": True}
    assert decide(short, "m")["verdict"] is None


def test_tasks_with_records_in_only_one_arm_outside_the_plan_are_listed_with_the_reason() -> None:
    from aeval.decide import render_decision

    common = ("write", "fix", "orchestrate")
    full = [r for arm in ("a", "p") for t in common for r in samples(arm, t)]
    full += samples("p", "cross")
    # 臂 A 另有一道计划之外的 daemon：不参与对照，但判定那一段要写出来。
    only_a = decide([*full, *samples("a", "daemon")], "m")
    assert only_a["tasks"] == sorted(common)
    assert {"task": "daemon", "reason": "only_a"} in only_a["excluded"]
    assert {"task": "cross", "reason": "platform_only"} in only_a["excluded"]
    text = render_decision(only_a)
    assert "「常驻」（daemon）：计划之外，只有臂 A 有记录" in text
    assert "「跨机器」（cross）：只在平台臂上跑，臂 A 跳过它" in text
    # 只有平台臂有 daemon：同样列出，写明是平台臂。
    only_p = decide([*full, *samples("p", "daemon")], "m")
    assert {"task": "daemon", "reason": "only_remote"} in only_p["excluded"]
    assert "「常驻」（daemon）：计划之外，只有平台臂有记录" in render_decision(only_p)
    # 两臂都跑了的计划之外的题进对照，不在列表里。
    both = decide([*full, *samples("a", "daemon"), *samples("p", "daemon")], "m")
    assert "daemon" in both["tasks"]
    assert all(e["task"] != "daemon" for e in both["excluded"])


def test_a_planned_task_missing_cannot_be_replaced_by_an_unplanned_one_for_enough_samples() -> None:
    # write、fix 每臂 5 次，完全没有 orchestrate；两臂另各跑 5 次计划外的 daemon：daemon 进对照，
    # 但「样本充足」只看计划内的三道题，缺 orchestrate 照样只作参考（#823 第 6 轮）。
    records = [r for arm in ("a", "p") for t in ("write", "fix") for r in samples(arm, t)]
    plain = decide(records, "m")
    assert plain["balanced"] is True and plain["enough_samples"] is False
    with_daemon = [*records, *samples("a", "daemon"), *samples("p", "daemon")]
    result = decide(with_daemon, "m")
    assert "daemon" in result["tasks"]
    assert result["balanced"] is True and result["verdict"] is not None
    assert result["enough_samples"] is False
    from aeval.decide import render_decision

    assert "样本不足" in render_decision(result)
    # 三道计划内的题齐了才算充足；多出来的 daemon 不影响。
    full = [*with_daemon, *samples("a", "orchestrate"), *samples("p", "orchestrate")]
    assert decide(full, "m")["enough_samples"] is True


def test_enough_samples_needs_five_valid_sessions_on_both_arms_for_each_planned_task() -> None:
    common = ("write", "fix", "orchestrate")
    full = [r for arm in ("a", "p") for t in common for r in samples(arm, t)]
    assert decide(full, "m")["enough_samples"] is True
    four = [
        r for arm in ("a", "p") for t in common for r in samples(arm, t, 4 if t == "fix" else 5)
    ]
    result = decide(four, "m")
    assert result["balanced"] is True and result["enough_samples"] is False
