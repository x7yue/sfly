"""`sfly.testing`：在 pytest 里执行节点（本地调试）。

对桩节点包（testdata/stub-package）执行节点，期望值与 Agent 的集成测试（agent/tests）一致：
日志的来源与级别、进度、指标、产物引用、失败与取消。
"""

from __future__ import annotations

import os
import stat
import time
from pathlib import Path

import pytest
from polling import wait_for

from sfly import feishu
from sfly.testing import run_node

STUB_SRC = Path(__file__).resolve().parents[3] / "testdata" / "stub-package" / "src"
TESTS = Path(__file__).resolve().parent


@pytest.fixture(autouse=True)
def stub_on_path(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.syspath_prepend(str(STUB_SRC))
    monkeypatch.syspath_prepend(str(TESTS))


def test_success_returns_outputs() -> None:
    from sfly_stub import echo

    result = run_node(echo, {"text": {"a": [1, "二"]}})

    assert result.status == "success"
    assert result.outputs == {"text": {"a": [1, "二"]}}
    assert result.error is None


def test_logs_have_the_same_sources_and_levels_as_on_the_agent() -> None:
    from sfly_stub import chatter

    result = run_node(chatter)

    assert result.status == "success", result.error
    got = sorted((line.source, line.level, line.message) for line in result.logs)
    assert got == sorted(
        [
            ("stdout", "info", "来自 print"),
            ("stderr", "error", "来自标准错误"),
            ("stdout", "info", "来自子进程"),
            ("stderr", "error", "子进程错误"),
            ("sdk", "debug", "sdk 调试"),
            ("sdk", "info", "sdk 信息 1"),
            ("sdk", "warn", "sdk 警告"),
            ("sdk", "error", "sdk 错误"),
        ]
    )
    # 同一来源内保持写入顺序。
    assert [line.message for line in result.logs if line.source == "sdk"] == [
        "sdk 调试",
        "sdk 信息 1",
        "sdk 警告",
        "sdk 错误",
    ]


def test_every_progress_report_is_returned() -> None:
    from sfly_stub import chatter

    result = run_node(chatter, {"steps": 3})

    assert [(p.current, p.total, p.message) for p in result.progress] == [
        (1, 3, "第 1 步"),
        (2, 3, "第 2 步"),
        (3, 3, "第 3 步"),
    ]


def test_declared_metrics_are_returned_and_undeclared_ones_dropped_with_a_warning() -> None:
    from sfly_stub import metrics

    result = run_node(
        metrics, {"steps": [["level", 1.5], ["total", 3], ["nope", 1], ["level", "nan"]]}
    )

    assert result.status == "success", result.error
    assert [(m.name, m.kind, m.value) for m in result.metrics] == [
        ("level", "gauge", 1.5),
        ("total", "counter", 3.0),
    ]
    warnings = [line.message for line in result.logs if line.level == "warn"]
    assert len(warnings) == 2
    assert "nope" in warnings[0] and "未声明" in warnings[0]
    assert "level" in warnings[1] and "有限" in warnings[1]


def test_labeled_points_are_returned_and_invalid_labels_dropped_with_one_warning_each() -> None:
    from sfly_stub import metrics

    long = "x" * 129
    result = run_node(
        metrics,
        {
            "steps": [
                ["conn", 1, {"host": "a", "port": 8080}],
                ["conn", 2, {"port": "8080", "host": "b"}],
                ["level", 3],
                ["conn", 4, {"host": "a"}],
                ["conn", 5, {"host": "a"}],
                ["conn", 6, {"host": "a", "port": "1", "db": "x"}],
                ["level", 7, {"host": "a"}],
                ["conn", 8, {"host": "", "port": "1"}],
                ["conn", 9, {"host": long, "port": "1"}],
                ["conn", 10, {"host": "x" * 128, "port": 1.5}],
            ]
        },
    )

    assert result.status == "success", result.error
    assert [(m.name, m.value, m.labels) for m in result.metrics] == [
        ("conn", 1.0, {"host": "a", "port": "8080"}),
        ("conn", 2.0, {"host": "b", "port": "8080"}),
        ("level", 3.0, {}),
        ("conn", 10.0, {"host": "x" * 128, "port": "1.5"}),
    ]
    warnings = [line.message for line in result.logs if line.level == "warn"]
    # 缺键的两次上报只警告一次。
    assert len(warnings) == 5, warnings
    assert "conn" in warnings[0] and "port" in warnings[0] and "缺少" in warnings[0]
    assert "conn" in warnings[1] and "db" in warnings[1] and "未声明" in warnings[1]
    assert "level" in warnings[2] and "没有声明标签键" in warnings[2]
    assert "conn" in warnings[3] and "host" in warnings[3] and "空" in warnings[3]
    assert "conn" in warnings[4] and "host" in warnings[4] and "128" in warnings[4]


def test_series_beyond_the_per_task_cap_are_dropped_with_one_warning_per_metric() -> None:
    from sfly_stub import metrics

    # 上限 1000 个序列：两个不带标签的指标（level、total）各占 1 个，conn 最多 998 个序列。
    hosts = [f"h{i}" for i in range(1000)]
    result = run_node(
        metrics,
        {
            "steps": [
                *(["conn", i, {"host": h, "port": 80}] for i, h in enumerate(hosts)),
                ["level", 1],
                ["conn", 2000, {"host": "h0", "port": 80}],
                ["conn", 3000, {"host": "h999", "port": 80}],
                ["total", 4],
            ]
        },
    )

    assert result.status == "success", result.error
    conn = [(m.labels["host"], m.value) for m in result.metrics if m.name == "conn"]
    assert len({host for host, _ in conn}) == 998
    assert conn[:2] == [("h0", 0.0), ("h1", 1.0)]
    assert conn[-2:] == [("h997", 997.0), ("h0", 2000.0)]
    assert [(m.name, m.value) for m in result.metrics if m.name != "conn"] == [
        ("level", 1.0),
        ("total", 4.0),
    ]
    warnings = [line.message for line in result.logs if line.level == "warn"]
    assert len(warnings) == 1, warnings
    assert "conn" in warnings[0] and "1000" in warnings[0]


def test_events_go_through_a_fifo_in_the_work_dir_and_none_are_lost(tmp_path: Path) -> None:
    from sfly_stub import metric_burst

    result = run_node(metric_burst, {"seconds": 0.5}, work_dir=tmp_path / "w")

    assert result.status == "success", result.error
    assert result.outputs is not None
    count = result.outputs["count"]
    assert count > 1000
    assert [m.value for m in result.metrics] == [float(i) for i in range(1, count + 1)]
    assert stat.S_ISFIFO(os.stat(tmp_path / "w" / "events.fifo").st_mode)
    assert not (tmp_path / "w" / "events.jsonl").exists()


def test_metric_rate_reports_sequence_numbers_at_the_given_rate(tmp_path: Path) -> None:
    from sfly_stub import metric_rate

    result = run_node(metric_rate, {"rate": 2000, "seconds": 0.5}, work_dir=tmp_path / "w")

    assert result.status == "success", result.error
    assert result.outputs is not None
    assert result.outputs["count"] == 1000
    # 按速率均匀上报，不会一口气写完：最后一次对时（第 900 次）要等到 0.45 秒。只断言这个下限——
    # 它由节拍保证，与机器快慢无关；上限取决于机器有多忙，不断言。
    assert result.outputs["elapsed"] >= 0.45
    assert result.outputs["max_behind_ms"] >= 0
    assert result.outputs["max_call_ms"] >= 0
    assert [(m.name, m.value) for m in result.metrics] == [
        ("seq", float(i)) for i in range(1, 1001)
    ]


def test_metric_clock_reports_the_wall_clock_time_of_each_call(tmp_path: Path) -> None:
    from sfly_stub import metric_clock

    before = time.time() * 1000
    result = run_node(metric_clock, {"rate": 2000, "seconds": 0.5}, work_dir=tmp_path / "w")
    after = time.time() * 1000

    assert result.status == "success", result.error
    assert result.outputs is not None
    assert result.outputs["count"] == 1000
    assert result.outputs["elapsed"] >= 0.45
    values = [m.value for m in result.metrics]
    assert [m.name for m in result.metrics] == ["clock_ms"] * 1000
    # 每次上报调用时的 Unix 毫秒数：单调不减，落在执行前后之间，并按速率铺满 seconds。
    assert values == sorted(values)
    assert before <= values[0] and values[-1] <= after
    assert values[-1] - values[0] >= 400


def test_stdout_rate_writes_numbered_lines_of_fixed_size_at_the_given_rate() -> None:
    from sfly_stub import stdout_rate

    # 每秒 0.1 MiB、每行 100 字节、0.5 秒：共 524 行。
    result = run_node(stdout_rate, {"mib_per_second": 0.1, "seconds": 0.5, "line_bytes": 100})

    assert result.status == "success", result.error
    assert result.outputs is not None
    assert result.outputs["lines"] == 524
    assert result.outputs["bytes"] == 52400
    # 最后一次对时（第 500 行）要等到 500 / 1048 ≈ 0.48 秒（每秒 524 / 0.5 行）。
    assert result.outputs["elapsed"] >= 0.45
    assert result.outputs["max_behind_ms"] >= 0
    lines = [line.message for line in result.logs if line.source == "stdout"]
    assert [int(line.split(" ", 1)[0]) for line in lines] == list(range(1, 525))
    # 每行连同换行正好 line_bytes 字节。
    assert {len(line) + 1 for line in lines} == {100}


def test_executor_crash_summary_keeps_the_stderr_tail_without_stderr_log(tmp_path: Path) -> None:
    from sfly_stub import write_failure

    result = run_node(
        write_failure, {"message": "OSError: [Errno 122] Disk quota exceeded"}, work_dir=tmp_path
    )

    assert result.status == "failed"
    assert result.error is not None
    assert "没有写出结果" in result.error.message
    assert "OSError: [Errno 122] Disk quota exceeded" in result.error.message


def test_task_info_is_local_and_procs_dir_is_in_the_work_dir(tmp_path: Path) -> None:
    from sfly_stub import task_info

    result = run_node(task_info, work_dir=tmp_path)

    assert result.status == "success", result.error
    assert result.outputs == {
        "run_id": "local",
        "node_id": "task_info",
        "task_id": "local",
        "attempt": 1,
        "procs_dir": str(tmp_path / "procs"),
    }


def test_artifacts_are_saved_in_the_work_dir_and_refs_are_local_paths(tmp_path: Path) -> None:
    from sfly_stub import artifacts

    result = run_node(
        artifacts, {"files": {"a.txt": "甲", "dir/b.json": "{}"}}, work_dir=tmp_path / "w"
    )

    assert result.status == "success", result.error
    root = tmp_path / "w" / "artifacts"
    assert result.artifacts_dir == root
    assert result.artifacts == {"a.txt": root / "a.txt", "dir/b.json": root / "dir" / "b.json"}
    assert (root / "a.txt").read_text(encoding="utf-8") == "甲"
    assert result.outputs == {
        "refs": {"a.txt": str(root / "a.txt"), "dir/b.json": str(root / "dir" / "b.json")}
    }


def test_exception_in_node_is_a_node_error_with_traceback() -> None:
    from sfly_stub import fail

    result = run_node(fail, {"message": "磁盘满了"})

    assert result.status == "failed"
    assert result.outputs is None
    assert result.error is not None
    assert result.error.kind == "node_error"
    assert result.error.type == "RuntimeError"
    assert result.error.message == "RuntimeError: 磁盘满了"
    assert "Traceback" in result.error.traceback


def test_a_failed_node_has_the_place_it_failed_and_a_traceback_without_executor_frames() -> None:
    # 和 Agent 上执行的结果一致（同一个执行器；Agent 一端在 agent/tests/execute.rs）：
    # 位置是节点代码里抛出的那一行，堆栈从节点代码开始。
    import inspect

    from sfly_stub import fail

    result = run_node(fail, {"message": "磁盘满了"})

    assert result.error is not None
    source, first = inspect.getsourcelines(fail)
    raised = first + next(i for i, line in enumerate(source) if "raise RuntimeError" in line)
    assert result.error.location == f"sfly_stub.fail 第 {raised} 行"
    assert "runner.py" not in result.error.traceback
    assert result.error.traceback.startswith("Traceback (most recent call last):\n  File ")
    assert "sfly_stub" in result.error.traceback.splitlines()[1]
    # 日志里先有一行出错位置（ERROR 级），再是堆栈（标准错误）。
    [place, *_] = [line for line in result.logs if line.message.startswith("出错位置：")]
    assert (place.source, place.level) == ("sdk", "error")
    assert place.message == f"出错位置：sfly_stub.fail 第 {raised} 行"


def test_a_failure_that_is_not_the_nodes_has_no_place() -> None:
    from sfly_stub import big

    result = run_node(big, {"size": 1024 * 1024})

    assert result.error is not None
    assert result.error.location is None


def test_output_over_1_mb_is_a_node_error() -> None:
    from sfly_stub import big

    result = run_node(big, {"size": 1024 * 1024})

    assert result.status == "failed"
    assert result.error is not None
    assert "节点返回值超过 1 MB 上限" in result.error.message


def test_invalid_inputs_are_a_config_error_and_the_node_does_not_run(tmp_path: Path) -> None:
    from sfly_stub import sleep

    result = run_node(sleep, {"seconds": "很久"}, work_dir=tmp_path / "w")
    missing = run_node(sleep, {})

    assert result.status == "failed"
    assert result.error is not None
    assert result.error.kind == "config_error"
    assert result.error.message == '输入 seconds 应为 number，实际是 "很久"'
    assert not (tmp_path / "w" / "task.json").exists()
    assert missing.error is not None
    assert missing.error.message == "缺少必填输入 seconds"


def test_an_input_the_node_does_not_declare_is_a_config_error_and_the_node_does_not_run(
    tmp_path: Path,
) -> None:
    from sfly_stub import sleep

    result = run_node(sleep, {"seconds": 30, "secnds": 1}, work_dir=tmp_path / "w")
    by_entry = run_node("sfly_stub:echo", {"text": "x", "extra": 1})

    # 本地调试和 Agent 上一样：在调用节点函数之前就失败，类型是 config_error（Agent 上不会重试）。
    assert result.status == "failed"
    assert result.error is not None
    assert result.error.kind == "config_error"
    assert result.error.message == "节点 sleep 没有声明输入 secnds，它声明的输入有：seconds"
    assert result.error.type is None
    assert result.error.traceback == ""
    assert [line for line in result.logs if line.level == "error"] == []
    assert by_entry.error is not None
    assert (by_entry.error.kind, by_entry.error.message) == (
        "config_error",
        "节点 echo 没有声明输入 extra，它声明的输入有：text",
    )


def test_entry_string_runs_the_same_node() -> None:

    result = run_node("sfly_stub:echo", {"text": "x"})

    assert result.outputs == {"text": "x"}


def test_simulated_cancel_raises_cancelled_in_the_node_and_finally_runs(tmp_path: Path) -> None:
    from sfly_stub import wait_cancel

    ready, report = tmp_path / "ready", tmp_path / "report"
    result = run_node(
        wait_cancel,
        {"ready_file": str(ready), "report_file": str(report)},
        cancel_when=lambda partial: ready.exists(),
    )

    assert result.status == "cancelled"
    assert result.error is not None
    assert result.error.message == "任务已取消，已终止进程树"
    # finally 里的清理执行了，并且看到了取消标记。
    assert report.read_text() == "cancelled"


def test_a_cancelled_node_logs_one_info_line_and_no_error_level_traceback(
    tmp_path: Path,
) -> None:
    from sfly_stub import wait_cancel

    ready = tmp_path / "ready"
    result = run_node(
        wait_cancel,
        {"ready_file": str(ready), "report_file": str(tmp_path / "report")},
        cancel_when=lambda partial: ready.exists(),
    )

    assert result.status == "cancelled"
    # 标准错误来源的日志是 ERROR 级：被取消不是节点出错，不往那里写堆栈，也不留 WARN。
    assert [line for line in result.logs if line.level in ("warn", "error")] == []
    assert not any("Traceback" in line.message for line in result.logs)
    [terminated] = [line for line in result.logs if "被终止" in line.message]
    assert (terminated.source, terminated.level) == ("sdk", "info")
    assert terminated.message.startswith("任务被终止（SIGTERM），执行到 sfly_stub.wait_cancel 第 ")


def test_cancel_kills_a_node_that_ignores_sigterm_once_the_grace_period_ends(
    tmp_path: Path,
) -> None:
    from sfly_stub import process_tree

    pid_file = tmp_path / "pids"
    started = time.monotonic()
    result = run_node(
        process_tree,
        {"pid_file": str(pid_file), "ignore_term": True},
        cancel_when=lambda partial: pid_file.exists(),
        grace=0.5,
    )

    assert result.status == "cancelled"
    assert time.monotonic() - started < 10
    _assert_all_exited(list(map(int, pid_file.read_text().split())))


def test_cancel_after_seconds() -> None:
    from sfly_stub import sleep

    result = run_node(sleep, {"seconds": 30}, cancel_after=0.3)

    assert result.status == "cancelled"


@pytest.mark.parametrize("error", [ProcessLookupError, FileNotFoundError])
def test_alive_treats_a_process_that_vanishes_before_proc_is_read_as_exited(
    monkeypatch: pytest.MonkeyPatch, error: type[OSError]
) -> None:
    # 竞态的确定性复现：os.kill(pid, 0) 时进程还在，读 /proc/<pid>/stat 时已经消失。
    monkeypatch.setattr(os, "kill", lambda pid, sig: None)

    def vanished(path: str, *args: object, **kwargs: object) -> None:
        raise error(3, "No such process", path)

    monkeypatch.setattr("builtins.open", vanished)

    assert not _alive(12345)


def _assert_all_exited(pids: list[int]) -> None:
    # SIGKILL 的投递是异步的：执行器只等得到组长，孙进程在高负载下可能稍后才真正退出。
    # 与 Agent 的同类测试（agent/tests/timeout.rs 的 assert_all_gone）一样限时轮询。
    wait_for(lambda: not any(_alive(pid) for pid in pids), 5, what="进程都退出")


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    # 僵尸进程（已退出未回收）也算退出。进程可能在 os.kill 之后、读 /proc 之前退出，
    # 这时读取会抛 ProcessLookupError 或 FileNotFoundError，同样算已退出。
    try:
        with open(f"/proc/{pid}/stat") as f:
            stat = f.read()
    except OSError:
        return False
    # 第三个字段是状态；命令名在括号里，可能有空格，从最后一个 ')' 之后取。
    return stat.rpartition(")")[2].split()[0] not in ("Z", "X")


AGENT_NODES = """
from sfly import AgentName, Context, node


@node
def reach(ctx: Context, source: AgentName, backup: AgentName | None = None) -> dict:
    return {"source": source, "backup": backup}
"""


def test_agent_inputs_are_agent_names(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # 「Agent」类型的输入（#197）：节点收到 Agent 名称，本地调试时不检查它是否注册过。
    (tmp_path / "agent_nodes.py").write_text(AGENT_NODES, encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))

    result = run_node("agent_nodes:reach", {"source": "agent-a"})
    both = run_node("agent_nodes:reach", {"source": "agent-a", "backup": "agent-b"})

    assert result.status == "success", result.error
    assert result.outputs == {"source": "agent-a", "backup": None}
    assert both.outputs == {"source": "agent-a", "backup": "agent-b"}


def test_an_agent_input_that_is_not_a_string_is_a_config_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "agent_nodes.py").write_text(AGENT_NODES, encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))

    result = run_node("agent_nodes:reach", {"source": 1})

    assert result.status == "failed"
    assert result.error is not None
    assert result.error.kind == "config_error"
    assert result.error.message == "输入 source 应为 string，实际是 1"


FEISHU_BOT_NODES = """
from sfly import Context, FeishuBot, node


@node
def alert(ctx: Context, bot: FeishuBot, backup: FeishuBot | None = None) -> dict:
    return {"bot": bot, "backup": backup, "is_str": isinstance(bot, str)}
"""


def test_feishu_bot_inputs_are_bot_names_and_need_no_registration_locally(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 「飞书机器人」类型的输入（#233）：节点收到机器人名称字符串；
    # 本地没有控制面，不检查机器人是否登记过。
    (tmp_path / "feishu_nodes.py").write_text(FEISHU_BOT_NODES, encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))

    result = run_node("feishu_nodes:alert", {"bot": "ops"})
    both = run_node("feishu_nodes:alert", {"bot": "ops", "backup": "dev"})

    assert result.status == "success", result.error
    assert result.outputs == {"bot": "ops", "backup": None, "is_str": True}
    assert both.outputs == {"bot": "ops", "backup": "dev", "is_str": True}


def test_a_feishu_bot_input_that_is_not_a_string_is_a_config_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    (tmp_path / "feishu_nodes.py").write_text(FEISHU_BOT_NODES, encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))

    result = run_node("feishu_nodes:alert", {"bot": 1})

    assert result.status == "failed"
    assert result.error is not None
    assert result.error.kind == "config_error"
    assert result.error.message == "输入 bot 应为 string，实际是 1"


def test_notifications_carry_the_bot_and_the_request_body_and_nothing_is_sent() -> None:
    # ctx.notify（#234）：请求体与控制面按文本格式组装的相同；本地没有控制面，不真的发送。
    from sfly_stub import notify

    result = run_node(notify, {"bot": "ops", "text": "指标越界", "at_all": True})
    plain = run_node(notify, {"bot": "ops", "text": '请 <at user_id="ou_1">张三</at> 看'})

    assert result.status == "success", result.error
    assert [(n.bot, n.body) for n in result.notifications] == [
        ("ops", {"msg_type": "text", "content": {"text": '指标越界<at user_id="all">所有人</at>'}}),
    ]
    assert [n.body for n in plain.notifications] == [
        {"msg_type": "text", "content": {"text": '请 <at user_id="ou_1">张三</at> 看'}},
    ]


@pytest.mark.parametrize(
    "text",
    ["a" * 30_000, "测" * 10_000, "😀" * 8_000, '"\n' * 15_000],
    ids=["ascii", "cjk", "emoji", "escaped"],
)
@pytest.mark.parametrize("at_all", [False, True])
def test_a_body_over_the_assembly_budget_has_its_text_truncated_like_on_the_control_plane(
    text: str, at_all: bool
) -> None:
    # 与控制面的文本格式相同（apps/server/src/feishu/messages.ts）：请求体（紧凑 JSON 的
    # UTF-8 字节数）不超过组装上限（20 KB 扣掉签名余量的 79 字节，#478），正文尽量多地保留，
    # 末尾接「…（已截断）」，「@所有人」仍在最后。
    import json

    from sfly_stub import notify

    result = run_node(notify, {"bot": "ops", "text": text, "at_all": at_all})

    assert result.status == "success", result.error
    [notification] = result.notifications
    size = len(json.dumps(notification.body, ensure_ascii=False, separators=(",", ":")).encode())
    assert feishu.BODY_BUDGET_BYTES - 16 < size <= feishu.BODY_BUDGET_BYTES
    sent = notification.body["content"]["text"]
    tail = "…（已截断）" + ('<at user_id="all">所有人</at>' if at_all else "")
    assert sent.endswith(tail)
    assert text.startswith(sent[: -len(tail)])


def test_a_body_of_exactly_the_assembly_budget_is_not_truncated() -> None:
    import json

    from sfly_stub import notify

    overhead = len(json.dumps({"msg_type": "text", "content": {"text": ""}}, separators=(",", ":")))
    exact = "a" * (feishu.BODY_BUDGET_BYTES - overhead)
    result = run_node(notify, {"bot": "ops", "text": exact})

    assert [n.body["content"]["text"] for n in result.notifications] == [exact]


def test_a_bot_not_passed_as_a_feishu_bot_input_is_not_notified_and_a_warning_is_logged() -> None:
    # 与平台相同：只能发给「飞书机器人」类型的参数传入的机器人，其余的不发送，任务日志里写 warning。
    from sfly_stub import notify

    result = run_node(notify, {"bot": "ops", "text": "x", "unlisted": "dev"})

    assert result.status == "success", result.error
    assert [n.bot for n in result.notifications] == ["ops"]
    warnings = [line for line in result.logs if line.level == "warn"]
    assert len(warnings) == 1, result.logs
    assert warnings[0].source == "system"
    assert "「dev」" in warnings[0].message
    assert "sfly.FeishuBot" in warnings[0].message


@pytest.mark.parametrize(
    ("args", "kwargs"),
    [
        ((1, "x"), {}),
        (("ops", None), {}),
        (("ops", "x"), {"at_all": "yes"}),
    ],
)
def test_notify_with_wrongly_typed_arguments_raises_type_error(
    args: tuple[object, ...], kwargs: dict[str, object]
) -> None:
    from sfly import Context

    ctx = Context(events_path=None, cancel_path=None)
    with pytest.raises(TypeError):
        ctx.notify(*args, **kwargs)  # type: ignore[arg-type]


# ---- ctx.notify(message=...)（原始消息）与 sfly.feishu.card（#235）----

CUSTOM_CARD = {
    "msg_type": "interactive",
    "card": {
        "schema": "2.0",
        "header": {"title": {"tag": "plain_text", "content": '压测 "A" 环境'}, "template": "red"},
        "body": {
            "elements": [
                {"tag": "markdown", "content": "**P99** 超标\n请 <at id=all></at> 看一下 😀"},
                {
                    "tag": "button",
                    "text": {"tag": "plain_text", "content": "查看"},
                    "behaviors": [{"type": "open_url", "default_url": "https://example.com/r/1"}],
                },
            ]
        },
    },
}


@pytest.mark.parametrize(
    "message",
    [
        CUSTOM_CARD,
        {"msg_type": "post", "content": {"post": {"zh_cn": {"title": "T", "content": [[]]}}}},
        {"msg_type": "image", "content": {"image_key": "img_v2_abc"}},
        {"msg_type": "share_chat", "content": {"share_chat_id": "oc_1"}},
        {"msg_type": "text", "content": {"text": "原始消息里的 text 不追加「@所有人」"}},
    ],
    ids=["interactive", "post", "image", "share_chat", "text"],
)
def test_a_raw_message_is_recorded_exactly_as_given(message: dict[str, object]) -> None:
    # ctx.notify(bot, message=...)：完整的飞书请求体，原样发出，不改写、不补字段
    # （控制面发的原始消息也是这样）。
    from sfly_stub import notify_message

    result = run_node(notify_message, {"bot": "ops", "message": message})

    assert result.status == "success", result.error
    assert [(n.bot, n.body) for n in result.notifications] == [("ops", message)]
    assert [line for line in result.logs if line.level == "warn"] == []


def test_a_raw_message_of_exactly_the_assembly_budget_is_sent_and_is_not_truncated() -> None:
    import json

    from sfly_stub import notify_message

    frame = {"msg_type": "text", "content": {"text": ""}}
    overhead = len(json.dumps(frame, ensure_ascii=False, separators=(",", ":")).encode())
    budget = feishu.BODY_BUDGET_BYTES - overhead
    exact = {"msg_type": "text", "content": {"text": "字" * (budget // 3)}}
    exact["content"]["text"] += "a" * (budget % 3)  # type: ignore[index]

    result = run_node(notify_message, {"bot": "ops", "message": exact})

    assert [n.body for n in result.notifications] == [exact]


@pytest.mark.parametrize(
    ("message", "reason"),
    [
        ([{"msg_type": "text"}], "不是一个对象"),
        ('{"msg_type": "text"}', "不是一个对象"),
        (5, "不是一个对象"),
        ({"content": {"text": "x"}}, "msg_type"),
        ({"msg_type": "audio", "content": {}}, "msg_type"),
        ({"msg_type": 1, "content": {}}, "msg_type"),
        ({"msg_type": "text", "content": {"text": "a" * (feishu.BODY_BUDGET_BYTES + 1)}}, "20 KB"),
        ({"msg_type": "text", "content": {"text": "字" * 7_000}}, "20 KB"),
    ],
    ids=[
        "list",
        "json-string",
        "number",
        "no-msg-type",
        "unknown-msg-type",
        "msg-type-int",
        "ascii-20kb",
        "cjk-20kb",
    ],
)
def test_an_invalid_raw_message_is_not_sent_a_warning_is_logged_and_the_node_is_unaffected(
    message: object, reason: str
) -> None:
    # 与控制面相同：只校验是对象、msg_type 是飞书支持的类型、不超过 20 KB；不合格的不发送，
    # 不截断，任务日志里写一条 warning 说明原因，调用不抛异常、节点照常成功。
    from sfly_stub import notify_message

    result = run_node(notify_message, {"bot": "ops", "message": message})

    assert result.status == "success", result.error
    assert result.notifications == []
    warnings = [line for line in result.logs if line.level == "warn"]
    assert len(warnings) == 1, result.logs
    assert warnings[0].source == "system"
    assert warnings[0].message.startswith("ctx.notify 的消息没有发送：")
    assert reason in warnings[0].message


def test_a_raw_message_to_a_bot_not_passed_as_a_feishu_bot_input_is_not_recorded() -> None:
    from sfly_stub import notify_message

    message = {"msg_type": "text", "content": {"text": "x"}}
    result = run_node(notify_message, {"bot": "ops", "message": message, "unlisted": "dev"})

    assert result.status == "success", result.error
    assert [n.bot for n in result.notifications] == ["ops"]
    [warning] = [line for line in result.logs if line.level == "warn"]
    assert "「dev」" in warning.message
    assert "sfly.FeishuBot" in warning.message


def test_card_messages_equal_what_the_canvas_markdown_card_sends() -> None:
    # sfly.feishu.card 与控制面共用卡片用例（test_feishu.py）；这里看它经 ctx.notify 到了通知列表。
    from sfly_stub import notify_card

    result = run_node(
        notify_card,
        {
            "bot": "ops",
            "title": "压测完成",
            "markdown": "**QPS** 1200，P99 35 ms",
            "color": "green",
        },
    )

    assert result.status == "success", result.error
    assert [(n.bot, n.body) for n in result.notifications] == [
        (
            "ops",
            {
                "msg_type": "interactive",
                "card": {
                    "schema": "2.0",
                    "header": {
                        "title": {"tag": "plain_text", "content": "压测完成"},
                        "template": "green",
                    },
                    "body": {
                        "elements": [{"tag": "markdown", "content": "**QPS** 1200，P99 35 ms"}]
                    },
                },
            },
        )
    ]


def test_a_card_over_the_assembly_budget_is_recorded_with_its_markdown_truncated() -> None:
    import json

    from sfly_stub import notify_card

    result = run_node(
        notify_card, {"bot": "ops", "title": "标题", "markdown": "测" * 10_000, "color": "orange"}
    )

    [notification] = result.notifications
    size = len(json.dumps(notification.body, ensure_ascii=False, separators=(",", ":")).encode())
    assert feishu.BODY_BUDGET_BYTES - 3 < size <= feishu.BODY_BUDGET_BYTES
    sent = notification.body["card"]["body"]["elements"][0]["content"]
    assert sent.endswith("…（已截断）")
    assert ("测" * 10_000).startswith(sent.removesuffix("…（已截断）"))


@pytest.mark.parametrize(
    ("args", "kwargs", "reason"),
    [
        (("ops", "x"), {"message": {"msg_type": "text"}}, "不能同时"),
        (("ops",), {}, "text"),
        (("ops",), {"message": None}, "text"),
        (("ops",), {"message": {"msg_type": "text"}, "at_all": True}, "at_all"),
        ((1,), {"message": {"msg_type": "text"}}, "bot"),
    ],
)
def test_notify_with_a_wrongly_shaped_call_raises_type_error(
    args: tuple[object, ...], kwargs: dict[str, object], reason: str
) -> None:
    # 文本和原始消息二选一：同时给、都不给、给原始消息还带 at_all（它只对文本有意义）都是编程错误。
    from sfly import Context

    ctx = Context(events_path=None, cancel_path=None)
    with pytest.raises(TypeError, match=reason):
        ctx.notify(*args, **kwargs)  # type: ignore[arg-type]


def test_actions_and_marks_are_returned_and_do_not_show_up_in_the_logs() -> None:
    from sfly_stub import actions

    result = run_node(actions)

    assert result.status == "success", result.error
    assert [(a.id, a.kind, a.name, a.parent, a.depth) for a in result.actions] == [
        (1, "action", "下单", None, 0),
        (2, "mark", "收到第一笔成交", 1, 1),
        (3, "action", "风控检查", 1, 1),
        (4, "action", "下单", None, 0),
    ]
    assert [(a.result, a.reason) for a in result.actions] == [
        ("success", None),
        (None, None),
        ("success", None),
        ("failed", "拒单：余额不足"),
    ]
    assert result.actions[0].fields == {"订单": "1001", "回报": "已成交"}
    assert result.action_summary is not None
    assert [(n.name, n.total, n.failed) for n in result.action_summary.names] == [
        ("下单", 2, 1),
        ("收到第一笔成交", 1, 0),
        ("风控检查", 1, 0),
    ]
    # 事件管道里的动作、标记和摘要不会当成不认识的内容记进日志。
    assert [line.message for line in result.logs] == ["动作前", "动作后"]


# ---- NaN 和无穷（#481）：JSON 里没有这些值，本地调试和 Agent 上给出一样的结果 ----


@pytest.mark.parametrize(
    ("node_name", "message"),
    [
        (
            "ratio_is_nan",
            "输出 ratio 的值是 NaN。JSON 里没有 NaN 和无穷，换成 None（表示没有值），"
            "或者换成字符串（例如 str(值)）再返回",
        ),
        (
            "nested_infinity",
            '输出 stats["items"][2] 的值是 Infinity。'
            "JSON 里没有 NaN 和无穷，换成 None（表示没有值），或者换成字符串（例如 str(值)）再返回",
        ),
    ],
)
def test_a_node_returning_nan_or_infinity_fails_with_the_message_the_agent_reports(
    node_name: str, message: str
) -> None:
    # 执行器是同一份代码：Agent 上执行和本地调试读到同一份失败的 output.json。
    import number_nodes

    result = run_node(getattr(number_nodes, node_name))

    assert result.status == "failed"
    assert result.outputs is None
    assert result.error is not None
    assert result.error.kind == "node_error"
    assert result.error.message == f"NodeOutputError: 节点返回值不能序列化为 JSON：{message}"


def test_progress_with_nan_or_infinity_is_dropped_with_one_warning_like_a_metric() -> None:
    import number_nodes

    result = run_node(number_nodes.non_finite_progress)

    assert result.status == "success", result.error
    assert [(p.current, p.total, p.message) for p in result.progress] == [(2, 10, "正常")]
    [warning] = [line for line in result.logs if line.level == "warn"]
    assert warning.source == "sdk"
    assert "ctx.progress" in warning.message
    assert "有限数值" in warning.message


def test_a_warning_does_not_quote_the_start_of_a_very_long_value() -> None:
    """很长的值只写类型和长度：截断后的内容里如果有 secret 值，前半截控制面认不出来。"""
    import number_nodes

    result = run_node(number_nodes.huge_integer_with_recognizable_digits)

    assert result.status == "success", result.error
    [warning] = [line for line in result.logs if line.level == "warn"]
    assert "ctx.progress" in warning.message
    assert "7777" not in warning.message
    assert "<int，400 个字符>" in warning.message


def test_a_raw_message_with_nan_is_not_sent_and_a_warning_names_the_place() -> None:
    import number_nodes

    result = run_node(number_nodes.notify_non_finite, {"bot": "ops"})

    assert result.status == "success", result.error
    assert result.notifications == []
    [warning] = [line for line in result.logs if line.level == "warn"]
    # 来源是 sdk（SDK 在节点里检查的），不是 system（控制面的校验）；sdk-reference 写明了。
    assert warning.source == "sdk"
    assert warning.message == (
        "ctx.notify 的消息没有发送：原始消息里有 NaN 或无穷（JSON 里没有这些值）："
        'content["n"]（NaN）'
    )
