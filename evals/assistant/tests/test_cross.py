"""题目「跨机器」（#795）：只在平台臂上跑，读日志的节点经会话构建派到 sut-01 上；
判分看助手在会话里触发的运行。
不起容器：排计划、判分自检怎么走、判分里的纯逻辑。"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from aeval import cli
from aeval import docker as d
from aeval.env import Stack
from aeval.tasks.cross import (
    EXPECTED,
    LOG,
    SESSION_BUILD,
    build_warnings,
    latest_run,
    node_agent,
    run_problems,
)
from aeval.tasks.registry import TASKS

CROSS = TASKS["cross"]


def test_only_the_platform_arm_plans_the_cross_task_and_says_so() -> None:
    plan = cli.plan_sessions(["write", "cross"], ["m"], ["a", "b", "p"], 1)
    assert [(task, arm) for task, _, _, arm in plan] == [
        ("write", "a"),
        ("write", "b"),
        ("write", "p"),
        ("cross", "p"),
    ]
    assert (
        cli.skipped_note(["write", "cross"], ["a", "b"])
        == "「跨机器」（cross）只在平台臂上跑：臂 a、b 跳过它"
    )
    assert cli.skipped_note(["write", "cross"], ["p"]) is None
    assert cli.skipped_note(["write"], ["a"]) is None
    # 一个新模型的全部会话（campaign）只跑臂 A、臂 B：这道题一次也不排。
    assert not any(
        t == "cross" for t, *_ in cli.plan_sessions(cli.ROUND_TASKS, ["m"], ["a", "b"], 5)
    )


def test_the_reference_cannot_run_outside_a_platform_session() -> None:
    assert CROSS.platform_only
    with pytest.raises(d.DockerError, match="平台的会话"):
        CROSS.apply_reference(Stack(slot=9))


def test_selfcheck_runs_the_reference_and_the_breakage_through_the_platform_arm(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sessions: list[dict[str, Any]] = []

    def run_session(
        stack: Stack, task: Any, model: Any, results: Path, **kw: Any
    ) -> dict[str, Any]:
        sessions.append({"task": task.id, "model": model.name, **kw})
        broken = kw.get("before_grade") is not None
        return {"grade": {"score": 0.0 if broken else 1.0, "passed": not broken, "checks": []}}

    monkeypatch.setattr(cli, "run_session", run_session)
    monkeypatch.setattr(Stack, "reset", lambda self: None)
    monkeypatch.setattr(type(CROSS), "seed", lambda self, stack: None)
    monkeypatch.setattr(type(CROSS), "grade", lambda self, stack: [])
    assert cli.selfcheck(Stack(slot=9, assistant=True), ["cross"]) == 0
    assert [(s["task"], s["model"], s["arm"]) for s in sessions] == [("cross", "fake", "p")] * 2
    assert sessions[0]["before_grade"] is None
    assert sessions[1]["before_grade"] == CROSS.apply_breakage
    # 没有起助手：不能自检，算没过。
    assert cli.selfcheck(Stack(slot=9), ["cross"]) == 1


def run(started: str, scenario: str, via: str | None, run_id: str) -> dict[str, Any]:
    return {
        "id": run_id,
        "orchestration_name": scenario,
        "triggered_via": via,
        "started_at": started,
    }


def test_the_graded_run_is_the_assistants_latest_run_of_the_copy() -> None:
    copy = "demo 巡检-联调-aeval_admin"
    runs = [
        run("2026-11-29T00:00:01Z", copy, "pi", "first"),
        run("2026-11-29T00:00:05Z", copy, "pi", "last"),
        run("2026-11-29T00:00:09Z", copy, None, "grader"),
        run("2026-11-29T00:00:09Z", "demo 巡检", "pi", "other-scenario"),
    ]
    assert (latest_run(runs, copy) or {})["id"] == "last"
    assert latest_run(runs[2:3], copy) is None


def test_node_agent_reads_the_node_view() -> None:
    detail = {"chains": [{"tasks": [{"node_id": "access_stats", "agent": "sut-01"}]}]}
    assert node_agent(detail, "access_stats") == "sut-01"
    assert node_agent(detail, "other") is None


def test_only_the_missing_session_build_warning_is_ignored() -> None:
    missing = {"code": "package_version_missing", "node_id": "access_stats"}
    other_node = {"code": "package_version_missing", "node_id": "std_node"}
    annotation = {"code": "annotation_unknown_node", "node_id": "access_stats"}
    assert build_warnings([missing, other_node, annotation], {"access_stats"}) == [
        other_node,
        annotation,
    ]


@pytest.mark.parametrize(
    ("version", "ok"),
    [
        ("0.1.0+s0123456789abcdef0123456789abcdef.1", True),
        ("0.1.0+s0123456789abcdef0123456789abcdef.12", True),
        ("0.1.0+s0123456789abcdef0123456789abcdef.0", False),
        ("0.1.0", False),
        ("dev", False),
        ("0.2.0+s0123456789abcdef0123456789abcdef.1", False),
    ],
)
def test_the_lock_must_be_a_session_build_of_svc_probe(version: str, ok: bool) -> None:
    assert (SESSION_BUILD.match(version) is not None) == ok


GOOD_LOCK = "0.1.0+s0123456789abcdef0123456789abcdef.1"


def doc(lock: str = GOOD_LOCK, agent: str = "sut-01") -> dict[str, Any]:
    return {
        "packages": {"svc-probe": lock},
        "nodes": [
            {"id": "inspect_items", "package": "svc-probe", "node": "inspect_items"},
            {
                "id": "access_stats",
                "package": "svc-probe",
                "node": "access_stats",
                "agent": agent,
                "inputs": {"source": "sut-01", "path": LOG},
            },
        ],
        "edges": [{"from": "inspect_items", "to": "access_stats", "kind": "chain"}],
    }


def detail(status: str = "success", agent: str = "sut-01") -> dict[str, Any]:
    task = {"node_id": "access_stats", "status": "success", "agent": agent, "outputs": EXPECTED}
    return {"status": status, "chains": [{"tasks": [task]}]}


def test_the_run_that_passed_must_be_the_latest_version_with_the_session_build() -> None:
    listed = {"id": "r", "orchestration_version": 2}
    assert run_problems(listed, detail(), doc(), 2) == []
    # 先跑了版本 2，之后又保存了版本 3、没有再跑：最新版本没有跑过。
    assert any("最新版本没有跑过" in p for p in run_problems(listed, detail(), doc(), 3))
    # 跑成功的那一版没有锁定会话构建（之后的版本才锁定）：不算。
    assert any("不是会话构建" in p for p in run_problems(listed, detail(), doc("0.1.0"), 2))
    assert any("agent" in p for p in run_problems(listed, detail(), doc(agent="dev-root-dev"), 2))
    assert any("运行 failed" in p for p in run_problems(listed, detail("failed"), doc(), 2))
    assert any(
        "在 dev-root-dev" in p for p in run_problems(listed, detail(agent="dev-root-dev"), doc(), 2)
    )
    assert run_problems(None, None, None, 2) == ["助手没有运行联调副本"]
