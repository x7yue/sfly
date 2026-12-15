"""「执行到哪」的取法本身（拼出来的栈直接测）、终止路径上的兜底、ctx.artifacts 与 ctx.task
（产物目录、任务信息）、失败结果里文字的上界（#723）。执行器的准备在 runner_protocol.py。"""

from __future__ import annotations

import json
import os
import sysconfig
import types
from pathlib import Path
from typing import Any

import pytest
from runner_protocol import (
    RAISED_HERE,
    events_of,
    execute,
    failed,
    frame_files,
    raised_line,
    terminate,
    write_module,
)

from sfly import Cancelled, runner

# ---- 「执行到哪」的取法本身：用拼出来的栈直接测，不需要真的被终止 ----


def frame_in(filename: str, function: str = "f", module: str = "fake") -> types.FrameType:
    """一个代码文件名是 `filename`、模块名是 `module` 的函数的栈帧（函数已经返回，帧对象还在）。"""
    namespace: dict[str, Any] = {"__name__": module}
    exec(  # 测试里造一个带指定文件名的帧
        compile(f"import sys\ndef {function}():\n    return sys._getframe()\n", filename, "exec"),
        namespace,
    )
    frame: types.FrameType = namespace[function]()
    return frame


def cancelled_through(*frames: types.FrameType) -> Cancelled:
    """栈是 `frames`（先外层后内层）的 `Cancelled`。"""
    traceback = None
    for frame in reversed(frames):
        traceback = types.TracebackType(traceback, frame, 0, 3)
    return Cancelled("任务被终止（SIGTERM）").with_traceback(traceback)


STDLIB = sysconfig.get_paths()["stdlib"]
NODE_FRAME = "/work/node.py"


def test_sdk_and_standard_library_frames_are_skipped_the_innermost_node_frame_is_reported() -> None:
    sdk = Path(runner.__file__).parent
    error = cancelled_through(
        frame_in(NODE_FRAME, "watch"),
        frame_in(str(sdk / "capabilities" / "base.py"), "call"),
        frame_in(f"{STDLIB}/threading.py", "wait"),
        frame_in("<frozen importlib._bootstrap>", "_find"),
    )

    assert runner._terminated_at(error) == "fake.watch 第 3 行"


STD_FILE = "/venv/site-packages/sfly_std/waiting.py"
PSUTIL_FILE = "/venv/lib/python3.12/site-packages/psutil/__init__.py"


def test_the_helper_the_user_called_is_the_supplement_not_the_internal_function_it_runs() -> None:
    # 真的辅助函数大多再调内部函数去等：补充写用户直接调用的那一个（`wait_for_port`），不是里面的
    # `poll_until`，更不是下划线开头的内部模块里的函数。
    error = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in(STD_FILE, "wait_for_port", "sfly_std.waiting"),
        frame_in(STD_FILE, "poll_until", "sfly_std.waiting"),
        frame_in("/venv/site-packages/sfly_std/_process.py", "alive", "sfly_std._process"),
        frame_in(f"{STDLIB}/socket.py", "create_connection", "socket"),
        frame_in(f"{STDLIB}/time.py", "sleep", "time"),
    )

    assert runner._terminated_at(error) == (
        "biz.checks.check 第 3 行（正在 sfly_std.waiting.wait_for_port 第 3 行）"
    )


def test_a_third_party_library_the_helper_calls_is_part_of_the_helper() -> None:
    # `sfly_std` 调到它依赖的 `psutil`、`httpx` 时被终止：不是「停在第三方库里」，位置仍是业务
    # 节点的那一行，
    # 补充是用户直接调用的辅助函数。
    error = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in(
            "/venv/site-packages/sfly_std/resources.py", "monitor_processes", "sfly_std.resources"
        ),
        frame_in("/venv/site-packages/sfly_std/resources.py", "_sample", "sfly_std.resources"),
        frame_in(PSUTIL_FILE, "pid", "psutil"),
        frame_in(PSUTIL_FILE, "_get_kinfo_proc", "psutil._psosx"),
    )

    assert runner._terminated_at(error) == (
        "biz.checks.check 第 3 行（正在 sfly_std.resources.monitor_processes 第 3 行）"
    )


def test_a_library_the_user_calls_directly_is_still_reported_as_the_library() -> None:
    # 用户自己的代码直接停在第三方库里（没有经过 `sfly_std`）：和以前一样报库里的位置。
    error = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in(PSUTIL_FILE, "pid", "psutil"),
    )

    assert runner._terminated_at(error) == "psutil.pid 第 3 行"


def test_a_callback_passed_to_a_helper_is_the_nodes_own_code_and_is_reported() -> None:
    callback_waiting = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in(STD_FILE, "poll_until", "sfly_std.waiting"),
        frame_in("/work/callbacks.py", "ready", "biz.callbacks"),
        frame_in(f"{STDLIB}/time.py", "sleep", "time"),
    )
    callback_calling_a_helper = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in(STD_FILE, "poll_until", "sfly_std.waiting"),
        frame_in("/work/callbacks.py", "ready", "biz.callbacks"),
        frame_in("/venv/site-packages/sfly_std/commands.py", "run_command", "sfly_std.commands"),
        frame_in(PSUTIL_FILE, "pid", "psutil"),
    )
    callback_in_a_library = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in(STD_FILE, "poll_until", "sfly_std.waiting"),
        frame_in("/work/callbacks.py", "ready", "biz.callbacks"),
        frame_in(PSUTIL_FILE, "pid", "psutil"),
    )

    # 停在回调里：报回调那一行，回调下面没有辅助函数时没有补充。
    assert runner._terminated_at(callback_waiting) == "biz.callbacks.ready 第 3 行"
    # 回调里又调了辅助函数：那一个是补充，它调到的 psutil 同样算辅助函数内部。
    assert runner._terminated_at(callback_calling_a_helper) == (
        "biz.callbacks.ready 第 3 行（正在 sfly_std.commands.run_command 第 3 行）"
    )
    # 回调自己（不经过 `sfly_std`）调到第三方库：和别处一样报库里的位置。
    assert runner._terminated_at(callback_in_a_library) == "psutil.pid 第 3 行"


def test_standard_library_frames_inside_a_helper_do_not_end_the_helpers_stack_segment() -> None:
    # 真实的 `with proc.oneshot():`：`sfly_std` → `contextlib` → psutil。标准库的帧夹在中间，后面的
    # psutil 仍然是辅助函数调到的库，不是节点自己的代码。
    error = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in("/venv/site-packages/sfly_std/resources.py", "sample", "sfly_std.resources"),
        frame_in(f"{STDLIB}/contextlib.py", "__enter__", "contextlib"),
        frame_in(PSUTIL_FILE, "oneshot", "psutil"),
    )

    assert runner._terminated_at(error) == (
        "biz.checks.check 第 3 行（正在 sfly_std.resources.sample 第 3 行）"
    )


def test_a_frame_without_a_file_inside_a_helper_is_not_taken_for_a_callback() -> None:
    # psutil 返回的 namedtuple，`__new__` 的文件名是 `<string>`：没有文件，看不出来历，不是用户
    # 传进去的回调；它留在辅助函数的栈段里，位置仍是业务节点调用辅助函数的那一行。
    error = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in(
            "/venv/site-packages/sfly_std/resources.py",
            "monitor_processes",
            "sfly_std.resources",
        ),
        frame_in(PSUTIL_FILE, "memory_info", "psutil"),
        frame_in("<string>", "__new__", "namedtuple_pmem"),
    )

    assert runner._terminated_at(error) == (
        "biz.checks.check 第 3 行（正在 sfly_std.resources.monitor_processes 第 3 行）"
    )


def test_the_node_package_metadata_is_only_read_when_the_stack_has_a_standard_package_frame(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 取「执行到哪」发生在收尾时间里：节点包的发行版信息（读全部发行版的元信息，发行版多时要几十
    # 毫秒）只有栈里出现 `sfly_std` 的帧时才用得上，没有时不读。
    calls: list[tuple[str, str | None]] = []
    real = runner._node_packages

    def spy(entry: str, package: str | None) -> set[str]:
        calls.append((entry, package))
        return real(entry, package)

    monkeypatch.setattr(runner, "_node_packages", spy)
    plain = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in(f"{STDLIB}/time.py", "sleep", "time"),
        frame_in(PSUTIL_FILE, "pid", "psutil"),
    )
    helper = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in(STD_FILE, "poll_until", "sfly_std.waiting"),
    )

    assert runner._terminated_at(plain, "biz.checks:check", "biz") == "psutil.pid 第 3 行"
    assert calls == []

    assert runner._terminated_at(helper, "biz.checks:check", "biz") == (
        "biz.checks.check 第 3 行（正在 sfly_std.waiting.poll_until 第 3 行）"
    )
    assert calls == [("biz.checks:check", "biz")]


def test_a_helper_wrapped_in_the_users_own_tool_module_reports_the_tool_module_line() -> None:
    # 用户把辅助函数再包一层自己的工具模块：最近的一帧用户代码是工具模块里调用它的那一行。
    error = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in("/work/tools.py", "wait_ready", "biz.tools"),
        frame_in(STD_FILE, "wait_for_port", "sfly_std.waiting"),
        frame_in(STD_FILE, "poll_until", "sfly_std.waiting"),
        frame_in(f"{STDLIB}/threading.py", "wait", "threading"),
    )

    assert runner._terminated_at(error) == (
        "biz.tools.wait_ready 第 3 行（正在 sfly_std.waiting.wait_for_port 第 3 行）"
    )


def test_a_standard_node_itself_keeps_reporting_the_place_inside_the_package() -> None:
    error = cancelled_through(
        frame_in("/venv/site-packages/sfly_std/shell.py", "shell", "sfly_std.shell"),
        frame_in("/venv/site-packages/sfly_std/commands.py", "run_command", "sfly_std.commands"),
        frame_in(f"{STDLIB}/subprocess.py", "wait", "subprocess"),
    )

    assert runner._terminated_at(error, "sfly_std.shell:shell") == (
        "sfly_std.commands.run_command 第 3 行"
    )
    # 标准节点自己的栈里没有「辅助函数内部」这回事，什么都不跳过：停在它调到的第三方库里，
    # 和以前一样报库里的位置（这一条不随 #568 变）。
    in_a_library = cancelled_through(
        frame_in("/venv/site-packages/sfly_std/shell.py", "shell", "sfly_std.shell"),
        frame_in("/venv/site-packages/sfly_std/commands.py", "run_command", "sfly_std.commands"),
        frame_in(PSUTIL_FILE, "pid", "psutil"),
    )
    assert runner._terminated_at(in_a_library, "sfly_std.shell:shell") == "psutil.pid 第 3 行"


def test_frames_of_other_packages_are_not_taken_for_the_standard_package() -> None:
    # 只认顶层模块叫 `sfly_std` 的：名字相近的第三方库、用户自己的 `sfly_std_extra` 不跳过。
    error = cancelled_through(
        frame_in(NODE_FRAME, "check", "biz.checks"),
        frame_in("/venv/site-packages/sfly_std_extra/x.py", "wait", "sfly_std_extra.x"),
    )

    assert runner._terminated_at(error) == "sfly_std_extra.x.wait 第 3 行"


def test_a_stack_of_only_runtime_and_standard_package_frames_reports_the_innermost_helper() -> None:
    # 整条栈都是辅助函数内部（入口不是 `sfly_std`，很难碰到）：先取最里面一帧 `sfly_std` 的帧，
    # 没有补充；没有 `sfly_std` 的帧时才取最里面一帧。
    only_helpers = cancelled_through(
        frame_in(STD_FILE, "wait_for_port", "sfly_std.waiting"),
        frame_in(STD_FILE, "poll_until", "sfly_std.waiting"),
        frame_in(f"{STDLIB}/time.py", "sleep", "time"),
    )
    only_runtime = cancelled_through(
        frame_in(f"{STDLIB}/threading.py", "wait", "threading"),
        frame_in(f"{STDLIB}/time.py", "sleep", "time"),
    )

    assert runner._terminated_at(only_helpers) == "sfly_std.waiting.poll_until 第 3 行"
    assert runner._terminated_at(only_runtime) == "time.sleep 第 3 行"


def test_a_frame_without_a_file_cannot_be_told_apart_so_it_counts_as_node_code() -> None:
    error = cancelled_through(
        frame_in(NODE_FRAME, "watch"),
        frame_in("<string>", "generated"),
        frame_in(f"{STDLIB}/threading.py", "wait"),
    )

    assert runner._terminated_at(error) == "fake.generated 第 3 行"
    assert runner._terminated_at(cancelled_through(frame_in("", "bare"))) == "fake.bare 第 3 行"


def test_frames_in_site_packages_are_not_the_standard_library_even_when_it_contains_them() -> None:
    # 有的 Python 把 site-packages 放在标准库目录里面：那里的文件不算标准库。
    error = cancelled_through(
        frame_in(NODE_FRAME, "watch"),
        frame_in(f"{STDLIB}/site-packages/requests/api.py", "get"),
        frame_in(f"{STDLIB}/socket.py", "recv"),
    )

    assert runner._terminated_at(error) == "fake.get 第 3 行"


def test_a_path_that_reaches_the_standard_library_through_a_symlink_still_counts(
    tmp_path: Path,
) -> None:
    link = tmp_path / "lib"
    link.symlink_to(STDLIB)
    error = cancelled_through(
        frame_in(NODE_FRAME, "watch"), frame_in(f"{link}/threading.py", "wait")
    )

    assert runner._terminated_at(error) == "fake.watch 第 3 行"


def test_on_a_case_insensitive_file_system_a_differently_cased_path_still_counts(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(os.path, "normcase", str.lower)
    error = cancelled_through(
        frame_in(NODE_FRAME, "watch"), frame_in(f"{STDLIB.upper()}/THREADING.PY", "wait")
    )

    assert runner._terminated_at(error) == "fake.watch 第 3 行"


def test_when_every_frame_is_skipped_the_innermost_one_is_reported() -> None:
    error = cancelled_through(
        frame_in(f"{STDLIB}/runpy.py", "run"), frame_in(f"{STDLIB}/threading.py", "wait")
    )

    assert runner._terminated_at(error) == "fake.wait 第 3 行"


def test_without_a_stack_there_is_no_place_and_the_message_only_gives_the_reason() -> None:
    assert runner._terminated_at(Cancelled("x")) is None
    assert runner._termination_message(Cancelled("下载被取消")) == "下载被取消"
    assert runner._termination_message(Cancelled()) == "任务被终止"


def test_failing_to_work_out_the_place_never_raises_on_the_termination_path(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def broken() -> None:
        raise RuntimeError("sysconfig 坏了")

    monkeypatch.setattr(runner, "_runtime_dirs", broken)
    error = cancelled_through(frame_in(NODE_FRAME, "watch"))

    assert runner._termination_message(error) == "任务被终止（SIGTERM）"


@pytest.mark.parametrize(
    "failure", [OSError("没有这个目录"), RuntimeError("写事件管道时出了别的错")]
)
def test_failing_to_write_the_log_line_does_not_lose_the_result(
    monkeypatch: pytest.MonkeyPatch, code_dir: Path, failure: Exception
) -> None:
    write_module(
        code_dir,
        "giveup",
        """
        from sfly import Cancelled

        def stop() -> None:
            raise Cancelled("取消")
        """,
    )
    monkeypatch.syspath_prepend(str(code_dir))

    def broken() -> None:
        raise failure

    monkeypatch.setattr(runner, "Context", broken)

    code, text = runner.run({"entry": "giveup:stop", "inputs": {}})

    assert code == 1
    assert json.loads(text)["error"]["type"] == "Cancelled"


def test_an_exception_raised_while_cleaning_up_after_cancelled_keeps_its_full_traceback(
    tmp_path: Path, code_dir: Path
) -> None:
    ready = tmp_path / "ready"
    write_module(
        code_dir,
        "broken",
        f"""
        import time
        from sfly import Cancelled

        def watch() -> None:
            open({str(ready)!r}, "w").close()
            try:
                time.sleep(60)
            except Cancelled:
                raise RuntimeError("收尾时出错")
        """,
    )

    run = terminate(tmp_path, code_dir, "broken:watch", ready)

    assert "Traceback (most recent call last)" in run.stderr
    assert "RuntimeError: 收尾时出错" in run.stderr
    # 清理时出的错是普通的失败：没有「任务被终止」那一行 INFO，只有普通失败的一行出错位置（#471）。
    [event] = events_of(tmp_path)
    assert (event["level"], event["message"].split(" 第 ")[0]) == (
        "error",
        "出错位置：broken.watch",
    )
    assert run.output is not None
    assert run.output["error"]["type"] == "RuntimeError"


def test_without_an_event_pipe_a_terminated_node_still_fails_quietly(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "giveup",
        """
        from sfly import Cancelled

        def stop() -> None:
            raise Cancelled()
        """,
    )

    run = execute(tmp_path, code_dir, "giveup:stop", env={"SFLY_EVENTS": None})

    assert run.returncode == 1
    assert run.stderr == ""
    assert run.output is not None
    assert run.output["error"]["type"] == "Cancelled"


def test_an_ordinary_exception_in_the_node_still_writes_its_full_traceback_to_stderr(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "boom",
        """
        def explode() -> None:
            raise ValueError("坏了")
        """,
    )

    run = execute(tmp_path, code_dir, "boom:explode")

    assert run.stderr.startswith("Traceback (most recent call last):\n")
    assert 'raise ValueError("坏了")' in run.stderr
    assert run.stderr.rstrip().endswith("ValueError: 坏了")
    # 普通失败没有「任务被终止」那一行 INFO；只有一行出错位置（#471）。
    assert [(e["level"], e["message"].split(" 第 ")[0]) for e in events_of(tmp_path)] == [
        ("error", "出错位置：boom.explode")
    ]


# ---- ctx.artifacts：保存到产物目录 SFLY_ARTIFACTS，返回产物引用（下载地址） ----
#
# Agent 通过 SFLY_ARTIFACTS_URL 告诉执行器产物的下载地址前缀；save 返回的引用就是
# 前缀 + 按路径段百分号编码的名称，节点把它写进输出，后续节点或界面据此下载。


def test_ctx_artifacts_save_writes_files_and_returns_download_urls(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "arts",
        """
        from pathlib import Path
        from sfly import Context

        def work(ctx: Context) -> dict:
            report = ctx.artifacts.save("report.json", '{"ok": true}')
            shot = ctx.artifacts.save("截图/第 1 张.png", b"\\x89PNG\\x00")
            src = Path("local.txt")
            src.write_text("copied", encoding="utf-8")
            copied = ctx.artifacts.save("logs/copy.txt", src)
            direct = ctx.artifacts.path("direct/out.csv")
            direct.write_text("a,b\\n", encoding="utf-8")
            return {
                "report": report,
                "shot": shot,
                "copied": copied,
                "direct": ctx.artifacts.ref("direct/out.csv"),
            }
        """,
    )

    run = execute(
        tmp_path,
        code_dir,
        "arts:work",
        env={"SFLY_ARTIFACTS_URL": "http://cp:8080/tasks/t-1/artifacts/"},
    )

    assert run.returncode == 0, run.stderr
    assert run.output is not None
    assert run.output["outputs"] == {
        "report": "http://cp:8080/tasks/t-1/artifacts/report.json",
        "shot": "http://cp:8080/tasks/t-1/artifacts/%E6%88%AA%E5%9B%BE/%E7%AC%AC%201%20%E5%BC%A0.png",
        "copied": "http://cp:8080/tasks/t-1/artifacts/logs/copy.txt",
        "direct": "http://cp:8080/tasks/t-1/artifacts/direct/out.csv",
    }
    artifacts = tmp_path / "work" / "artifacts"
    assert (artifacts / "report.json").read_text(encoding="utf-8") == '{"ok": true}'
    assert (artifacts / "截图" / "第 1 张.png").read_bytes() == b"\x89PNG\x00"
    assert (artifacts / "logs" / "copy.txt").read_text(encoding="utf-8") == "copied"
    assert (artifacts / "direct" / "out.csv").read_text(encoding="utf-8") == "a,b\n"


def test_ctx_artifacts_without_url_returns_local_paths(tmp_path: Path, code_dir: Path) -> None:
    write_module(
        code_dir,
        "local",
        """
        from sfly import Context

        def work(ctx: Context) -> dict:
            return {"path": ctx.artifacts.save("a.txt", "x")}
        """,
    )

    run = execute(tmp_path, code_dir, "local:work")

    assert run.returncode == 0, run.stderr
    assert run.output is not None
    assert run.output["outputs"]["path"] == str(tmp_path / "work" / "artifacts" / "a.txt")


@pytest.mark.parametrize("name", ["", "../x", "a/../b", "/abs", "a//b", "a\\b", ".", "a/./b"])
def test_ctx_artifacts_rejects_names_outside_the_artifacts_dir(tmp_path: Path, name: str) -> None:
    from sfly import Context

    ctx = Context(events_path=None, artifacts_dir=tmp_path / "artifacts")
    with pytest.raises(ValueError, match="产物名称"):
        ctx.artifacts.save(name, "x")
    assert not (tmp_path / "x").exists()


TASK_INFO_NODE = """
from sfly import Context

def info(ctx: Context) -> dict:
    t = ctx.task
    return {
        "task": [t.run_id, t.node_id, t.task_id, t.attempt],
        "procs_dir": str(ctx.procs_dir),
    }
"""

#: Agent 写的 task.json 里的任务信息（agent/src/executor.rs）。
AGENT_TASK = {"task_id": "task-9", "attempt": 2, "run_id": "run-7", "node_id": "start-db"}


def test_ctx_task_and_procs_dir_come_from_the_agent(tmp_path: Path, code_dir: Path) -> None:
    write_module(code_dir, "info", TASK_INFO_NODE)
    procs = tmp_path / "home" / "procs" / "run-7"

    run = execute(
        tmp_path, code_dir, "info:info", env={"SFLY_PROCS": str(procs)}, task_fields=AGENT_TASK
    )

    assert run.returncode == 0, run.stderr
    assert run.output is not None
    assert run.output["outputs"] == {
        "task": ["run-7", "start-db", "task-9", 2],
        "procs_dir": str(procs),
    }


def test_without_sfly_procs_from_an_older_agent_procs_dir_is_under_sfly_home(
    tmp_path: Path, code_dir: Path
) -> None:
    # 低于 0.0.4 的 Agent 不设置 SFLY_PROCS：取 Agent 默认布局下的位置（不会被旧 Agent 清理）。
    write_module(code_dir, "info", TASK_INFO_NODE)
    home = tmp_path / "home"

    run = execute(
        tmp_path, code_dir, "info:info", env={"SFLY_HOME": str(home)}, task_fields=AGENT_TASK
    )

    assert run.returncode == 0, run.stderr
    assert run.output is not None
    assert run.output["outputs"]["procs_dir"] == str(home / "procs" / "run-7")


def test_context_outside_an_executor_has_local_task_info(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from sfly import Context, TaskInfo

    monkeypatch.delenv("SFLY_TASK", raising=False)
    monkeypatch.delenv("SFLY_PROCS", raising=False)
    monkeypatch.setenv("SFLY_HOME", str(tmp_path))

    ctx = Context(events_path=None)

    assert ctx.task == TaskInfo(run_id="local", node_id="local", task_id="local", attempt=1)
    assert ctx.procs_dir == tmp_path / "procs" / "local"


# ---- 失败结果里的文字有上界（#723）----


def test_a_huge_exception_text_is_bounded_and_the_type_the_place_and_both_ends_survive(
    tmp_path: Path, code_dir: Path
) -> None:
    """异常的文字有几 MiB：说明留首尾各一半、堆栈只留帧，不重复同一段文字；类型和出错的位置照旧在；
    output.json 远小于 Agent 的读取上限（16 MiB），完整的文字在标准错误里。"""
    write_module(
        code_dir,
        "huge",
        f"""
        def work(size: int) -> dict:
            raise RuntimeError("起头" + "e" * size + "收尾")  {RAISED_HERE}
        """,
    )
    size = 3 * 1024 * 1024

    run, error = failed(tmp_path, code_dir, "huge:work", inputs={"size": size})

    assert error["type"] == "RuntimeError"
    assert error["location"] == f"huge.work 第 {raised_line(code_dir, 'huge')} 行"
    message = error["message"]
    assert message.startswith("RuntimeError: 起头eeee")
    assert message.endswith("eeee收尾")
    assert "异常的文字有" in message and "字节没有保留" in message
    assert len(message.encode("utf-8")) < runner.MAX_FAILURE_MESSAGE_BYTES + 400
    # 堆栈：看得到节点那一帧，末尾没有再存一份异常的文字
    traceback_text = error["traceback"]
    assert traceback_text.startswith("Traceback (most recent call last):")
    assert frame_files(traceback_text) == [str(code_dir / "huge.py")]
    assert "e" * 1000 not in traceback_text
    assert "这条异常的文字就是上面的说明" in traceback_text
    assert len(traceback_text.encode("utf-8")) < 4096
    assert run.output is not None
    assert len(json.dumps(run.output)) < 200 * 1024
    # 完整的文字写进了标准错误（任务日志里有全文）
    assert len(run.stderr) > size


def test_a_multibyte_exception_text_is_bounded_by_bytes_and_cut_on_character_boundaries(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "wide",
        """
        def work(count: int) -> dict:
            raise ValueError("中" * count)
        """,
    )

    # 4 万个字符、12 万字节：字符数在 64 KiB 之下，字节数超过
    _, error = failed(tmp_path, code_dir, "wide:work", inputs={"count": 40_000})

    message = error["message"]
    assert len(message.encode("utf-8")) < runner.MAX_FAILURE_MESSAGE_BYTES + 400
    assert message.startswith("ValueError: 中中")
    assert message.endswith("中中")
    assert "异常的文字有 120" in message  # 异常的类型加文字共 12 万多字节
    message.encode("utf-8")  # 整段都是合法的 UTF-8：没有切在字符中间


def test_a_failure_within_the_limits_is_unchanged(tmp_path: Path, code_dir: Path) -> None:
    """没超过上限的失败一个字不变：说明还在堆栈的末尾（和以前一样）。
    说明正好等于上限时不动，多 1 个字节才省。"""
    write_module(
        code_dir,
        "modest",
        """
        def work(size: int) -> dict:
            raise ValueError("x" * size)
        """,
    )

    _, error = failed(tmp_path, code_dir, "modest:work", inputs={"size": 10_000})
    assert error["message"] == "ValueError: " + "x" * 10_000
    assert error["traceback"].endswith(error["message"] + "\n")
    assert "没有保留" not in error["traceback"]

    exactly = runner.MAX_FAILURE_MESSAGE_BYTES - len("ValueError: ")
    _, error = failed(tmp_path, code_dir, "modest:work", inputs={"size": exactly})
    assert error["message"] == "ValueError: " + "x" * exactly

    _, error = failed(tmp_path, code_dir, "modest:work", inputs={"size": exactly + 1})
    assert "异常的文字有" in error["message"]


def test_a_bound_text_keeps_both_ends_and_says_how_much_was_left_out() -> None:
    limit = 100
    assert runner._bound_text("a" * limit, limit, "说明") == "a" * limit
    assert runner._bound_text("", limit, "说明") == ""
    text = "头" + "m" * 500 + "尾"  # 506 字节，头和尾各 3 个字节
    bounded = runner._bound_text(text, limit, "说明")
    # 首尾各留 50 字节，中间 406 字节没有保留
    assert bounded.startswith(
        "头" + "m" * 47 + "\n\n…（说明有 506 字节，超过 100 字节：中间 406 字节没有保留"
    )
    assert bounded.endswith("\n\n" + "m" * 47 + "尾")
    # 切点落在一个多字节字符中间时，那个字符整个不留，不出现乱码
    cut = runner._bound_text("中" * 40, 100, "说明")
    assert "�" not in cut
    assert cut.startswith("中" * 16 + "\n\n") and cut.endswith("\n\n" + "中" * 16)
    assert "中间 24 字节没有保留" in cut


def test_a_bound_traceback_keeps_the_last_frames_from_the_start_of_a_frame() -> None:
    frames = "".join(
        f'  File "/code/m.py", line {i}, in f{i}\n    call_{i}()\n' for i in range(1, 2001)
    )
    text = "Traceback (most recent call last):\n" + frames + "ValueError: boom\n"
    limit = 4096

    bounded = runner._bound_traceback(text, limit)

    assert bounded.startswith("…（堆栈有 ")
    body = bounded.split("…\n", 1)[1]
    assert len(body.encode("utf-8")) <= limit
    assert body.startswith('  File "/code/m.py"'), "从一帧的开头起"
    assert body.endswith(
        "call_2000()\n    ValueError: boom\n".replace("    ValueError", "ValueError")
    )
    assert runner._bound_traceback(text, 10 * len(text)) == text


def test_the_exception_text_is_not_stored_twice_when_the_message_is_cut(
    tmp_path: Path, code_dir: Path
) -> None:
    """说明被截短了，堆栈末尾那份（同一段文字）不留；说明没截短时堆栈末尾还是它。"""
    message, traceback_text = runner._bound_failure(
        "E: " + "z" * 200_000,
        'Traceback (most recent call last):\n  File "a.py", line 1, in f\n    g()\nE: '
        + "z" * 200_000
        + "\n",
        "E: " + "z" * 200_000 + "\n",
    )
    assert "z" * 200_000 not in traceback_text
    assert len(message.encode("utf-8")) < runner.MAX_FAILURE_MESSAGE_BYTES + 400
    assert traceback_text.startswith("Traceback")
    short_message, short_tb = runner._bound_failure(
        "E: boom", "Traceback\n  File 'a'\nE: boom\n", "E: boom\n"
    )
    assert short_message == "E: boom"
    assert short_tb.endswith("E: boom\n")


def test_a_huge_chained_exception_bounds_the_traceback_and_keeps_the_last_frames(
    tmp_path: Path, code_dir: Path
) -> None:
    """说明很短、堆栈很长（异常链里前一条异常的文字有 1 MiB，在堆栈中间）：
    堆栈限到 64 KiB，只留最后的几帧，说明一个字不变；省掉的东西前面写明了多少。"""
    write_module(
        code_dir,
        "chained",
        f"""
        def work(size: int) -> dict:
            try:
                raise ValueError("a" * size)
            except ValueError as error:
                raise RuntimeError("最后的") from error  {RAISED_HERE}
        """,
    )

    _, error = failed(tmp_path, code_dir, "chained:work", inputs={"size": 1024 * 1024})

    assert error["message"] == "RuntimeError: 最后的"
    traceback_text = error["traceback"]
    assert len(traceback_text.encode("utf-8")) < runner.MAX_FAILURE_TRACEBACK_BYTES + 400
    assert traceback_text.startswith("…（堆栈有 ")
    assert "没有保留，只留最后的几帧" in traceback_text
    # 最后的一帧（节点里 raise 的那一行）还在
    assert 'raise RuntimeError("最后的") from error' in traceback_text
    assert error["location"] == f"chained.work 第 {raised_line(code_dir, 'chained')} 行"


def test_a_traceback_over_the_limit_is_cut_in_failure_results_too() -> None:
    """限长在 `_bound_failure` 里生效：堆栈超过上限时只留最后几帧，说明不动。"""
    frames = "".join(
        f'  File "/code/m.py", line {i}, in f{i}\n    call_{i}()\n' for i in range(1, 3001)
    )
    own = "ValueError: boom\n"
    tb = "Traceback (most recent call last):\n" + frames + own

    message, bounded = runner._bound_failure("ValueError: boom", tb, own)

    assert message == "ValueError: boom"
    assert len(bounded.encode("utf-8")) < runner.MAX_FAILURE_TRACEBACK_BYTES + 400
    assert bounded.startswith("…（堆栈有 ")
    assert "call_3000()" in bounded and "call_1()" not in bounded
