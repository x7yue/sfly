"""`sfly run actions` 按运行一次读出各任务的动作摘要（#530）：一次运行的请求数与任务数无关。
连到没有这个接口的旧控制面（按运行读的摘要 404）时退回逐个任务读，输出和以前一样。"""

from __future__ import annotations

import argparse
import io
from typing import Any

from sfly.cli.client import ApiError
from sfly.cli.output import Output
from sfly.cli.run_results import _actions
from sfly.cli.session import Session

RUN = "00000000-0000-4000-8000-000000000001"
BATCH = f"/runs/{RUN}/actions/summary"


def _summary(failed: int = 0, total: int = 2) -> dict[str, Any]:
    return {
        "total": total,
        "marks": 0,
        "reported": total,
        "capped": False,
        "control_plane_capped": False,
        "capped_at": None,
        "agent_capped_at": None,
        "failed_total": failed,
        "names": [
            {
                "name": "下单",
                "total": total,
                "failed": failed,
                "reported": total,
                "capped_at": None,
                "agent_capped_at": None,
            }
        ],
        "names_complete": True,
        "unlisted": None,
        "running": [],
        "running_complete": True,
        "lists_trimmed": False,
        "recent": [],
        "recent_failed": [],
    }


def _run(tasks: int) -> dict[str, Any]:
    """有 `tasks` 个任务（节点）的运行视图：每个节点一次尝试。"""
    return {
        "id": RUN,
        "chains": [
            {
                "id": "c-1",
                "chain_id": "entry",
                "name": None,
                "depth": 0,
                "nodes": [
                    {
                        "node_id": f"n{index}",
                        "kind": "package",
                        "status": "success",
                        "attempts": [
                            {
                                "task_id": f"task-{index}",
                                "attempt": 1,
                                "status": "success",
                            }
                        ],
                    }
                    for index in range(tasks)
                ],
            }
        ],
    }


class _Client:
    """运行视图 + 按运行读的摘要；`batch_404` 模拟没有这个接口的旧控制面。"""

    def __init__(self, tasks: int, *, batch_404: bool = False) -> None:
        self.run = _run(tasks)
        self.batch_404 = batch_404
        self.batch: dict[str, Any] = {
            "tasks": [{"task_id": f"task-{index}", "summary": _summary()} for index in range(tasks)]
        }
        self.asked: list[str] = []

    def get(self, path: str) -> Any:
        self.asked.append(path)
        if path == f"/runs/{RUN}":
            return self.run
        if path == BATCH:
            if self.batch_404:
                raise ApiError(404, "not_found", "not found")
            return self.batch
        if path.startswith("/tasks/"):
            return _summary()
        raise AssertionError(path)


def _execute(client: _Client, *, failed: bool = False, limit: int = 20) -> str:
    stdout = io.StringIO()
    session = Session(client, Output(json_mode=False, stdout=stdout))  # type: ignore[arg-type]
    args = argparse.Namespace(run=RUN, failed=failed, node=None, limit=limit)
    _actions(session, args)
    return stdout.getvalue()


def test_a_thirty_task_run_reads_the_actions_in_one_request() -> None:
    client = _Client(30)
    text = _execute(client, limit=30)

    # 读运行视图一次、按运行读摘要一次；没有逐个任务的请求。
    assert client.asked == [f"/runs/{RUN}", BATCH]
    assert "task-0" in text and "task-29" in text


def test_an_old_control_plane_without_the_batch_endpoint_falls_back_to_each_task() -> None:
    client = _Client(3, batch_404=True)
    text = _execute(client)

    assert client.asked == [
        f"/runs/{RUN}",
        BATCH,
        "/tasks/task-0/actions/summary",
        "/tasks/task-1/actions/summary",
        "/tasks/task-2/actions/summary",
    ]
    assert "task-0" in text and "task-2" in text


def test_tasks_not_in_the_batch_result_are_left_out_like_an_empty_summary() -> None:
    # 没有记录过动作的任务不在按运行读的结果里：和逐个任务读到的空摘要一样，不列出来。
    client = _Client(3)
    client.batch["tasks"] = [task for task in client.batch["tasks"] if task["task_id"] != "task-1"]
    text = _execute(client)

    assert client.asked == [f"/runs/{RUN}", BATCH]
    assert "task-0" in text and "task-1" not in text and "task-2" in text
