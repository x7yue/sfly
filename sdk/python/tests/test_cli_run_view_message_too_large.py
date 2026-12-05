"""派发消息超限、没有派发的失败节点：运行视图里没有输入，命令行的几种输出照常显示失败原因。
视图是真实控制面对这种失败的返回（长字符串缩短、时间固定）。"""

from __future__ import annotations

from typing import Any

from sfly.cli.run_query import describe, render
from sfly.cli.run_results import describe_outputs, render_outputs

MESSAGE = (
    "节点 sink的输入太大，没有派发：派发消息 120435 字节（约 0.11 MiB），"
    "超过上限 100000 字节（0.10 MiB，Agent 一次最多收这么多）。\n"
    "最大的几个：v0 0.03 MiB、v1 0.03 MiB、v2 0.03 MiB（共 4 个输入）。\n"
    "把大的数据存成产物（ctx.artifacts.save），输入里传产物引用；或者把节点拆开，每个只接需要的输出。"
)

VIEW: dict[str, Any] = {
    "id": "78a7dd0f-9c73-480c-8316-c411eae7b200",
    "project": "default",
    "orchestration_id": "db9f07eb-7bd5-4838-aee2-2e55fe7cedbb",
    "orchestration_version": 1,
    "status": "failed",
    "triggered_by": "tester",
    "triggered_via": None,
    "params": {"p": "aaaaaaaaaaaa", "q": "q"},
    "preset": None,
    "started_at": "2026-01-01T00:00:00.000Z",
    "ended_at": "2026-01-01T00:00:00.000Z",
    "cancel": None,
    "run_notification": None,
    "secrets_oversize": False,
    "secrets_withheld": False,
    "secret_refs": {},
    "late_reports_dropped": 0,
    "chains": [
        {
            "id": "77eb494c-d494-82a8-9423-a3d65581ff56",
            "chain_id": "entry",
            "name": None,
            "parent_chain_instance_id": None,
            "async_node_id": None,
            "depth": 0,
            "status": "failed",
            "params": {"p": "aaaaaaaaaaaa", "q": "q"},
            "started_at": "2026-01-01T00:00:00.000Z",
            "ended_at": "2026-01-01T00:00:00.000Z",
            "nodes": [
                {
                    "node_id": "entry",
                    "kind": "entry",
                    "status": "success",
                    "agent": None,
                    "outputs": {},
                    "outputs_omitted_bytes": None,
                    "error": None,
                    "attempts": [
                        {
                            "task_id": "a3ad8157-29ec-8f18-a101-6f2073581ab9",
                            "attempt": 1,
                            "status": "success",
                            "agent": None,
                            "inputs": None,
                            "inputs_omitted_bytes": None,
                            "outputs": {},
                            "outputs_omitted_bytes": None,
                            "error": None,
                            "queued_at": "2026-01-01T00:00:00.000Z",
                            "started_at": "2026-01-01T00:00:00.000Z",
                            "ended_at": "2026-01-01T00:00:00.000Z",
                            "start_clock_offset": None,
                            "end_clock_offset": None,
                            "progress": None,
                            "current_action": None,
                            "queue_wait": None,
                        }
                    ],
                },
                {
                    "node_id": "sink",
                    "kind": "package",
                    "status": "failed",
                    "agent": "agent-a",
                    "outputs": None,
                    "outputs_omitted_bytes": None,
                    "error": {
                        "kind": "config_error",
                        "message": MESSAGE,
                        "location": None,
                    },
                    "attempts": [
                        {
                            "task_id": "679cd3ed-6008-8e7c-a7f7-115ffb399d5f",
                            "attempt": 1,
                            "status": "failed",
                            "agent": "agent-a",
                            "inputs": None,
                            "inputs_omitted_bytes": None,
                            "outputs": None,
                            "outputs_omitted_bytes": None,
                            "error": {
                                "kind": "config_error",
                                "message": MESSAGE,
                                "location": None,
                            },
                            "queued_at": "2026-01-01T00:00:00.000Z",
                            "started_at": None,
                            "ended_at": "2026-01-01T00:00:00.000Z",
                            "start_clock_offset": None,
                            "end_clock_offset": None,
                            "progress": None,
                            "current_action": None,
                            "queue_wait": None,
                        }
                    ],
                },
            ],
        }
    ],
}


def _sink(view: dict[str, Any]) -> dict[str, Any]:
    return next(n for n in view["chains"][0]["nodes"] if n["id"] == "sink")


def test_run_show_json_lists_the_failed_node_with_one_config_error_attempt() -> None:
    view = describe(VIEW, None)

    assert view["status"] == "failed"
    sink = _sink(view)
    assert sink["status"] == "failed"
    assert sink["error"]["kind"] == "config_error"
    assert len(sink["attempts"]) == 1
    assert sink["attempts"][0]["error"]["kind"] == "config_error"


def test_run_show_text_names_the_cause_and_the_input_sizes() -> None:
    text = render(describe(VIEW, None))

    assert "config_error" in text or "配置错误" in text
    assert "超过上限" in text
    assert "v0" in text


def test_outputs_have_no_row_for_a_node_that_was_never_dispatched() -> None:
    assert describe_outputs(VIEW, None) == []
    assert "sink" not in render_outputs(VIEW["id"], [], selected=False)


def test_the_view_carries_no_input_values_and_no_omitted_size() -> None:
    sink = next(n for n in VIEW["chains"][0]["nodes"] if n["node_id"] == "sink")

    for attempt in sink["attempts"]:
        assert attempt["inputs"] is None
        assert attempt["inputs_omitted_bytes"] is None
