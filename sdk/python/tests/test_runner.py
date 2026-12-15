"""切入点 B（SDK 一侧）：直接按本地协议运行执行器 `python -m sfly.runner`。

本地协议（docs/ARCHITECTURE.md §5.4）：Agent 写好 task.json，通过环境变量
SFLY_TASK / SFLY_OUTPUT / SFLY_ARTIFACTS / SFLY_EVENTS / SFLY_CANCEL 启动执行器；
执行器调用节点后把结果写到 SFLY_OUTPUT。

这里放执行与结果：返回值怎么读怎么写、非有限数和超长整数怎么丢、上下文事件（日志、进度、
指标）怎么写、输入与声明对不上时怎么先失败。被终止、失败堆栈、位置判定分在
test_runner_stopped.py、test_runner_traceback.py、test_runner_location.py，
共用的准备在 runner_protocol.py（#1026）。"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest
from polling import wait_for
from runner_protocol import SDK_SRC, events_of, execute, write_module

from sfly import runner


def test_calls_node_with_inputs_and_writes_return_value(tmp_path: Path, code_dir: Path) -> None:
    write_module(
        code_dir,
        "demo",
        """
        from sfly import Context, node

        @node(outputs=["text"])
        def echo(ctx: Context, text: str, times: int = 1) -> dict:
            assert isinstance(ctx, Context)
            return {"text": text * times}
        """,
    )

    run = execute(tmp_path, code_dir, "demo:echo", {"text": "ab", "times": 2})

    assert run.returncode == 0, run.stderr
    assert run.output == {"status": "success", "outputs": {"text": "abab"}}


def test_node_without_context_and_returning_none_outputs_empty_object(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "plain",
        """
        def noop(value: int = 0) -> None:
            assert value == 3
        """,
    )

    run = execute(tmp_path, code_dir, "plain:noop", {"value": 3})

    assert run.returncode == 0, run.stderr
    assert run.output == {"status": "success", "outputs": {}}


def test_exception_in_node_becomes_failure_with_message_and_traceback(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "boom",
        """
        def explode(reason: str) -> dict:
            raise ValueError(f"坏了：{reason}")
        """,
    )

    run = execute(tmp_path, code_dir, "boom:explode", {"reason": "磁盘满"})

    assert run.returncode == 1
    assert run.output is not None
    assert run.output["status"] == "failed"
    error = run.output["error"]
    assert error["type"] == "ValueError"
    assert error["message"] == "ValueError: 坏了：磁盘满"
    assert 'raise ValueError(f"坏了：{reason}")' in error["traceback"]
    assert "ValueError: 坏了：磁盘满" in run.stderr


def test_floats_are_read_from_task_json_and_written_to_output_json_as_the_same_double(
    tmp_path: Path, code_dir: Path
) -> None:
    """数值经过执行器保持不变（#450）：输入里的小数读成写出者的那个双精度数，输出写成它的最短表示。
    前几个数用只做近似解析的实现会差最后一位；比较 repr，负零和 0.0 也要区分。"""
    values = [
        29491.727857142858,
        7.038531e-26,
        123456789.12345679,
        60.157000000000004,
        60.157,
        0.1,
        1e-7,
        5e-324,
        1.7976931348623157e308,
        -0.0,
    ]
    write_module(code_dir, "numbers", "def f(xs: list) -> dict:\n    return {'xs': xs}\n")

    run = execute(tmp_path, code_dir, "numbers:f", {"xs": values})

    assert run.returncode == 0, run.stderr
    assert run.output is not None
    assert [repr(x) for x in run.output["outputs"]["xs"]] == [repr(x) for x in values]
    text = (tmp_path / "work" / "output.json").read_text(encoding="utf-8")
    assert "60.157000000000004" in text
    assert "29491.727857142858" in text


@pytest.mark.parametrize(
    ("source", "message"),
    [
        ("def f() -> list:\n    return [1]\n", "节点返回值必须是 JSON 对象（dict），实际为 list"),
        ("def f() -> dict:\n    return {'x': object()}\n", "节点返回值不能序列化为 JSON"),
        ("def f() -> dict:\n    return {'x': 'a' * (1024 * 1024)}\n", "节点返回值超过 1 MB 上限"),
    ],
)
def test_invalid_return_value_is_a_failure(
    tmp_path: Path, code_dir: Path, source: str, message: str
) -> None:
    write_module(code_dir, "bad", source)

    run = execute(tmp_path, code_dir, "bad:f")

    assert run.returncode == 1
    assert run.output is not None
    assert run.output["status"] == "failed"
    assert message in run.output["error"]["message"]


NON_FINITE_OUTPUTS = [
    ("ratio_is_nan", "输出 ratio 的值是 NaN"),
    ("nested_infinity", '输出 stats["items"][2] 的值是 Infinity'),
    ("several", '输出里有 3 处 NaN 或无穷：a（NaN）、b[0]（-Infinity）、c["d"]（NaN）'),
]


@pytest.mark.parametrize(("node_name", "where"), NON_FINITE_OUTPUTS)
def test_a_return_value_with_nan_or_infinity_fails_and_says_which_output_and_what_to_do(
    tmp_path: Path, code_dir: Path, node_name: str, where: str
) -> None:
    """JSON 里没有 NaN 和无穷（#481）：任务失败，错误信息写明是哪个输出、怎么办，
    而不是写出一份 Agent 读不了的 output.json，让任务以「执行器异常退出」失败。"""
    shutil.copy(Path(__file__).with_name("number_nodes.py"), code_dir)

    run = execute(tmp_path, code_dir, f"number_nodes:{node_name}")

    assert run.returncode == 1
    assert run.output is not None
    assert run.output["status"] == "failed"
    message = run.output["error"]["message"]
    assert message.startswith("NodeOutputError: 节点返回值不能序列化为 JSON：")
    assert where in message
    assert "换成 None" in message
    assert "字符串" in message


def test_other_unserializable_values_keep_the_standard_message(
    tmp_path: Path, code_dir: Path
) -> None:
    shutil.copy(Path(__file__).with_name("number_nodes.py"), code_dir)

    run = execute(tmp_path, code_dir, "number_nodes:not_serializable")

    assert run.output is not None
    assert run.output["error"]["message"] == (
        "NodeOutputError: 节点返回值不能序列化为 JSON："
        "Object of type object is not JSON serializable"
    )


def test_ctx_progress_drops_non_finite_numbers_with_one_warning(
    tmp_path: Path, code_dir: Path
) -> None:
    """NaN 和无穷写进事件管道是非法的 JSON，Agent 读不了，只会留下一行看不懂的日志（#481）：
    和 `ctx.metric` 一样，在 SDK 里丢掉，写一条警告日志。"""
    shutil.copy(Path(__file__).with_name("number_nodes.py"), code_dir)

    run = execute(tmp_path, code_dir, "number_nodes:non_finite_progress")

    assert run.returncode == 0, run.stderr
    events = events_of(tmp_path)
    assert [
        (e["type"], e["current"], e["total"], e["message"])
        for e in events
        if e["type"] == "progress"
    ] == [
        ("progress", 2, 10, "正常"),
    ]
    warnings = [e["message"] for e in events if e["type"] == "log" and e["level"] == "warn"]
    assert len(warnings) == 1
    assert "ctx.progress" in warnings[0]
    assert "有限数值" in warnings[0]


@pytest.mark.parametrize(
    ("node_name", "where"),
    [
        ("nan_beside_a_key_json_cannot_write", "输出 a 的值是 NaN"),
        (
            "nan_under_a_key_json_cannot_write",
            "输出里有 2 处 NaN 或无穷：n（NaN）、x[b'k']（Infinity）",
        ),
    ],
)
def test_finding_the_place_of_a_nan_does_not_trip_over_a_key_json_cannot_write(
    tmp_path: Path, code_dir: Path, node_name: str, where: str
) -> None:
    """字典的键是 bytes 这类 JSON 写不了的东西时，找位置的遍历不能自己抛异常：
    那样任务的错误会变成 `TypeError`，堆栈落在执行器里，盖住 NaN 这个真正的原因。"""
    shutil.copy(Path(__file__).with_name("number_nodes.py"), code_dir)

    run = execute(tmp_path, code_dir, f"number_nodes:{node_name}")

    assert run.output is not None
    message = run.output["error"]["message"]
    assert message.startswith("NodeOutputError: 节点返回值不能序列化为 JSON：")
    assert where in message


def test_when_finding_the_place_fails_the_original_error_is_reported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """位置只是附带的信息：取不到时报原来的错误，不让取位置的异常盖住它。"""

    def broken(value: object) -> list[tuple[str, float]]:
        raise RuntimeError("取位置时出的错")

    monkeypatch.setattr(runner, "non_finite_places", broken)

    with pytest.raises(runner.NodeOutputError) as raised:
        runner._encode({"a": float("nan")})

    message = str(raised.value)
    assert message.startswith(
        "节点返回值不能序列化为 JSON：Out of range float values are not JSON compliant"
    )
    assert "输出" not in message


def test_ctx_progress_drops_integers_too_big_for_a_float_with_one_warning(
    tmp_path: Path, code_dir: Path
) -> None:
    """`math.isfinite(10**400)` 抛 `OverflowError`：不能让节点因此失败（#481）。"""
    shutil.copy(Path(__file__).with_name("number_nodes.py"), code_dir)

    run = execute(tmp_path, code_dir, "number_nodes:huge_integer_progress")

    assert run.returncode == 0, run.stderr
    events = events_of(tmp_path)
    assert [(e["current"], e["total"]) for e in events if e["type"] == "progress"] == [(2, 10)]
    warnings = [e["message"] for e in events if e["type"] == "log" and e["level"] == "warn"]
    assert len(warnings) == 1
    assert "ctx.progress" in warnings[0]
    assert len(warnings[0]) < 300


def test_ctx_metric_drops_integers_too_big_for_a_float_like_progress(
    tmp_path: Path, code_dir: Path
) -> None:
    shutil.copy(Path(__file__).with_name("number_nodes.py"), code_dir)

    run = execute(tmp_path, code_dir, "number_nodes:huge_integer_metric")

    assert run.returncode == 0, run.stderr
    events = events_of(tmp_path)
    assert [e["value"] for e in events if e["type"] == "metric"] == [1.5]
    warnings = [e["message"] for e in events if e["type"] == "log" and e["level"] == "warn"]
    assert len(warnings) == 1
    assert "指标 'tps'" in warnings[0]
    assert len(warnings[0]) < 300


def test_the_progress_warning_does_not_hide_a_metric_named_progress(
    tmp_path: Path, code_dir: Path
) -> None:
    """两种警告各写一次：`ctx.progress` 先警告过，名叫 `progress` 的指标的警告也照常写。"""
    shutil.copy(Path(__file__).with_name("number_nodes.py"), code_dir)

    run = execute(
        tmp_path, code_dir, "number_nodes:non_finite_progress_and_a_metric_named_progress"
    )

    assert run.returncode == 0, run.stderr
    warnings = [
        e["message"] for e in events_of(tmp_path) if e["type"] == "log" and e["level"] == "warn"
    ]
    assert len(warnings) == 2
    assert "ctx.progress" in warnings[0]
    assert "指标 'progress'" in warnings[1]


def test_missing_entry_is_a_failure(tmp_path: Path, code_dir: Path) -> None:
    run = execute(tmp_path, code_dir, "no_such_module:f")

    assert run.returncode == 1
    assert run.output is not None
    assert run.output["error"]["type"] == "ModuleNotFoundError"


#: 执行器启动路径上推迟导入的标准库模块（#76）：每个任务一个进程，它们只在构造 Context、保存产物、
#: 节点失败时才用到。这个测试防止以后又在 sfly 或 sfly.runner 的模块顶层导入它们。
DEFERRED_MODULES = {
    "pathlib",
    "shutil",
    "threading",
    "traceback",
    # 取被终止时执行到哪要用到标准库的目录，只在节点被终止时才导入。
    "sysconfig",
    "urllib.parse",
    # 下载产物（sfly.download）只在节点调用 ctx.artifacts.download 时才导入。
    "urllib.request",
    "http.client",
    "sfly.download",
    # 动作和标记（sfly.actions）只在节点第一次用到 ctx.action、ctx.mark 时才导入。
    "sfly.actions",
}


def test_startup_path_does_not_import_deferred_modules(tmp_path: Path, code_dir: Path) -> None:
    # 节点模块被导入时记下已经导入的模块：这就是执行器从解释器启动到开始导入节点模块之间导入的。
    write_module(
        code_dir,
        "probe",
        """
        import sys

        LOADED = sorted(sys.modules)

        def loaded() -> dict:
            return {"modules": LOADED}
        """,
    )
    # 解释器自己启动时（site 等）就导入的不算：不同的 Python 和 venv 可能不一样。
    baseline = subprocess.run(
        [sys.executable, "-c", "import sys, json; print(json.dumps(sorted(sys.modules)))"],
        capture_output=True,
        text=True,
        check=True,
    ).stdout

    run = execute(tmp_path, code_dir, "probe:loaded")

    assert run.returncode == 0, run.stderr
    assert run.output is not None
    loaded = set(run.output["outputs"]["modules"]) - set(json.loads(baseline))
    assert "sfly.context" in loaded
    assert loaded & DEFERRED_MODULES == set()


def test_ctx_log_writes_leveled_log_events(tmp_path: Path, code_dir: Path) -> None:
    write_module(
        code_dir,
        "logs",
        """
        from sfly import Context

        def work(ctx: Context, url: str) -> dict:
            ctx.log.debug("准备")
            ctx.log.info("checking %s", url)
            ctx.log.warning("慢：%d ms", 1500)
            ctx.log.error("失败\\n第二行")
            ctx.log("默认级别")
            ctx.log("显式级别", level="warn")
            return {}
        """,
    )
    before = int(time.time() * 1000)

    run = execute(tmp_path, code_dir, "logs:work", {"url": "http://x"})

    assert run.returncode == 0, run.stderr
    events = events_of(tmp_path)
    assert [(e["type"], e["level"], e["message"]) for e in events] == [
        ("log", "debug", "准备"),
        ("log", "info", "checking http://x"),
        ("log", "warn", "慢：1500 ms"),
        ("log", "error", "失败\n第二行"),
        ("log", "info", "默认级别"),
        ("log", "warn", "显式级别"),
    ]
    after = int(time.time() * 1000)
    assert all(before <= e["ts"] <= after for e in events)


def test_ctx_log_exception_includes_traceback(tmp_path: Path, code_dir: Path) -> None:
    write_module(
        code_dir,
        "exc",
        """
        from sfly import Context

        def work(ctx: Context) -> dict:
            try:
                raise KeyError("k")
            except KeyError:
                ctx.log.exception("处理失败")
            return {}
        """,
    )

    run = execute(tmp_path, code_dir, "exc:work")

    assert run.returncode == 0, run.stderr
    [event] = events_of(tmp_path)
    assert event["level"] == "error"
    assert event["message"].startswith("处理失败\nTraceback")
    assert "KeyError: 'k'" in event["message"]


def test_ctx_progress_writes_progress_events(tmp_path: Path, code_dir: Path) -> None:
    write_module(
        code_dir,
        "prog",
        """
        from sfly import Context

        def work(ctx: Context) -> dict:
            ctx.progress(1, 3, "建立连接")
            ctx.progress(2.5, 3)
            ctx.progress(7)
            return {}
        """,
    )

    run = execute(tmp_path, code_dir, "prog:work")

    assert run.returncode == 0, run.stderr
    assert [(e["type"], e["current"], e["total"], e["message"]) for e in events_of(tmp_path)] == [
        ("progress", 1, 3, "建立连接"),
        ("progress", 2.5, 3, ""),
        ("progress", 7, None, ""),
    ]


def test_ctx_metric_writes_declared_metrics_and_drops_the_rest_with_a_warning(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "bench",
        """
        from sfly import Context, Metric, node

        @node(metrics=[Metric("tps", "req/s"), Metric("requests", kind="counter")])
        def work(ctx: Context) -> dict:
            ctx.metric("tps", 12.5)
            ctx.metric("requests", 3)
            ctx.metric("tsp", 1)
            ctx.metric("tsp", 2)
            ctx.metric("tps", float("nan"))
            ctx.metric("tps", float("inf"))
            ctx.metric("tps", 13)
            return {}
        """,
    )

    run = execute(tmp_path, code_dir, "bench:work")

    assert run.returncode == 0, run.stderr
    events = events_of(tmp_path)
    assert [(e["name"], e["kind"], e["value"]) for e in events if e["type"] == "metric"] == [
        ("tps", "gauge", 12.5),
        ("requests", "counter", 3),
        ("tps", "gauge", 13),
    ]
    assert all(isinstance(e["ts"], int) for e in events)
    # 每个指标名、每种原因只警告一次，避免刷屏。
    warnings = [e["message"] for e in events if e["type"] == "log"]
    assert all(e["level"] == "warn" for e in events if e["type"] == "log")
    assert len(warnings) == 2
    assert "tsp" in warnings[0] and "未声明" in warnings[0]
    assert "tps" in warnings[1] and "有限" in warnings[1]


def test_events_from_threads_are_whole_lines(tmp_path: Path, code_dir: Path) -> None:
    write_module(
        code_dir,
        "threads",
        """
        import threading
        from sfly import Context

        def work(ctx: Context) -> dict:
            def spam(n):
                for i in range(200):
                    ctx.log.info("线程 %d 第 %d 条 " + "x" * 500, n, i)
            threads = [threading.Thread(target=spam, args=(n,)) for n in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            return {}
        """,
    )

    run = execute(tmp_path, code_dir, "threads:work")

    assert run.returncode == 0, run.stderr
    assert len(events_of(tmp_path)) == 800


def test_context_without_events_file_does_not_fail(tmp_path: Path) -> None:
    from sfly import Context

    ctx = Context(events_path=None)
    ctx.log.info("丢弃")
    ctx.progress(1, 2)


def test_ctx_cancelled_reflects_the_cancel_marker(tmp_path: Path) -> None:
    from sfly import Context

    marker = tmp_path / "cancel"
    ctx = Context(events_path=None, cancel_path=marker)
    assert ctx.cancelled() is False
    marker.write_text("")
    assert ctx.cancelled() is True
    assert Context(events_path=None, cancel_path=None).cancelled() is False


def test_sigterm_raises_cancelled_in_the_node_so_cleanup_runs(
    tmp_path: Path, code_dir: Path
) -> None:
    """Agent 取消任务时先写取消标记再发 SIGTERM。

    节点里抛出 sfly.Cancelled，finally 能看到 ctx.cancelled()。
    """
    ready = tmp_path / "ready"
    report = tmp_path / "report"
    write_module(
        code_dir,
        "slow",
        f"""
        import time
        from sfly import Context

        def wait(ctx: Context) -> None:
            open({str(ready)!r}, "w").close()
            try:
                time.sleep(60)
            except Exception:
                # Cancelled 不是 Exception 的子类，不会被宽泛的 except 吞掉。
                open({str(report)!r}, "w").write("swallowed ")
                raise
            finally:
                with open({str(report)!r}, "a") as f:
                    f.write(f"cancelled={{ctx.cancelled()}}")
        """,
    )
    work = tmp_path / "work"
    work.mkdir()
    (work / "task.json").write_text(json.dumps({"entry": "slow:wait", "inputs": {}}))
    env = {
        **os.environ,
        "PYTHONPATH": os.pathsep.join([str(SDK_SRC), str(code_dir)]),
        "SFLY_TASK": str(work / "task.json"),
        "SFLY_OUTPUT": str(work / "output.json"),
        "SFLY_EVENTS": str(work / "events.jsonl"),
        "SFLY_CANCEL": str(work / "cancel"),
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "sfly.runner"], cwd=work, env=env, stderr=subprocess.PIPE
    )
    wait_for(ready.exists, 30, what="节点启动")
    (work / "cancel").write_text("")
    proc.terminate()
    _, stderr = proc.communicate(timeout=10)

    assert report.read_text() == "cancelled=True", stderr
    assert proc.returncode == 1
    output = json.loads((work / "output.json").read_text())
    assert output["status"] == "failed"
    assert output["error"]["type"] == "Cancelled"


# ---- 没有声明的输入：调用节点函数之前就失败，记为配置错误 ----
#
# 派发给节点的输入里有节点没有声明的名字（多半是写错了参数名）时，不让它跑进函数里再抛
# `TypeError: f() got an unexpected keyword argument`（那会记成 node_error 并按重试次数重试）：
# 执行器在调用前就以 config_error 失败，信息里写出多出来的名字和节点声明的输入。


def test_inputs_the_node_does_not_declare_fail_as_config_error_before_the_node_runs(
    tmp_path: Path, code_dir: Path
) -> None:
    ran = tmp_path / "ran"
    write_module(
        code_dir,
        "load",
        f"""
        from sfly import Context

        def http_load(
            ctx: Context, url: str, duration: float = 1.0, concurrency: int = 1
        ) -> dict:
            open({str(ran)!r}, "w").close()
            return {{}}
        """,
    )

    run = execute(tmp_path, code_dir, "load:http_load", {"url": "http://x", "duraton": 2})

    assert run.returncode == 1
    assert not ran.exists()
    # 配置错误没有异常类型和堆栈，标准错误里也不写：错误信息就是原因。
    assert run.stderr == ""
    assert run.output == {
        "status": "failed",
        "error": {
            "kind": "config_error",
            "message": (
                "节点 http_load 没有声明输入 duraton，它声明的输入有：url、duration、concurrency"
            ),
        },
    }


def test_every_undeclared_input_is_named_and_the_context_parameter_is_not_an_input(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "two",
        """
        from sfly import Context

        def work(ctx: Context, *, a: int, b: int = 0) -> dict:
            return {}
        """,
    )

    run = execute(tmp_path, code_dir, "two:work", {"a": 1, "x": 1, "ctx": 2, "y": 3})

    assert run.output is not None
    assert run.output["error"] == {
        "kind": "config_error",
        "message": "节点 work 没有声明输入 x、ctx、y，它声明的输入有：a、b",
    }


def test_a_node_without_inputs_says_it_takes_none(tmp_path: Path, code_dir: Path) -> None:
    write_module(
        code_dir,
        "bare",
        """
        def ping() -> dict:
            return {}
        """,
    )

    run = execute(tmp_path, code_dir, "bare:ping", {"x": 1})

    assert run.output is not None
    assert run.output["error"] == {
        "kind": "config_error",
        "message": "节点 ping 没有声明输入 x，它不接收任何输入",
    }


def test_the_node_name_in_the_message_is_the_one_the_node_declares(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "named",
        """
        from sfly import node

        @node(name="http-load", title="压测")
        def run_load(url: str) -> dict:
            return {}
        """,
    )

    run = execute(tmp_path, code_dir, "named:run_load", {"url": "u", "urll": "u"})

    assert run.output is not None
    assert run.output["error"]["message"].startswith("节点 http-load 没有声明输入 urll，")


def test_declared_inputs_missing_optional_ones_and_kwargs_nodes_are_not_affected(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "ok",
        """
        def work(a: int, b: int = 2) -> dict:
            return {"sum": a + b}

        def anything(**kwargs) -> dict:
            return {"names": sorted(kwargs)}
        """,
    )

    declared = execute(tmp_path, code_dir, "ok:work", {"a": 1})
    kwargs = execute(tmp_path, code_dir, "ok:anything", {"x": 1, "y": 2})

    assert declared.output == {"status": "success", "outputs": {"sum": 3}}
    assert kwargs.output == {"status": "success", "outputs": {"names": ["x", "y"]}}


def test_a_type_error_raised_inside_the_node_is_still_a_node_error(
    tmp_path: Path, code_dir: Path
) -> None:
    # 只拦调用之前的「没有声明的输入」：节点自己抛出的 TypeError 是节点出错，堆栈照旧。
    write_module(
        code_dir,
        "typo",
        """
        def work(a: int) -> dict:
            return {"x": a + "1"}
        """,
    )

    run = execute(tmp_path, code_dir, "typo:work", {"a": 1})

    assert run.output is not None
    assert run.output["error"]["type"] == "TypeError"
    assert "kind" not in run.output["error"]
    assert "Traceback" in run.stderr
