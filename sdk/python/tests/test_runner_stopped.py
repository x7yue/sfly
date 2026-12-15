"""执行器被终止时不写堆栈，只留一行「执行到哪」：终止本身、标准库与第三方库里停在哪里、
节点包与旁边的库怎么区分（#471）。跑节点、等 ready 再发 SIGTERM 的 `terminate` 在
runner_protocol.py。"""

from __future__ import annotations

from pathlib import Path

import pytest
from runner_protocol import events_of, execute, terminate, write_module

# ---- 被终止（取消、超时、被停止子流程节点停止）不写堆栈 ----
#
# 这三种情况 Agent 都是写取消标记再发 SIGTERM，执行器看到的都是节点里抛出的 `Cancelled`：
# 它是正常终止，不是节点出错，日志里不写 ERROR 级的堆栈，只留一行 INFO 的「执行到哪」：
# 被终止已经由任务状态表达，不是需要处理的问题，所以不是 WARN。


def test_a_terminated_node_writes_one_info_line_saying_where_instead_of_a_traceback(
    tmp_path: Path, code_dir: Path
) -> None:
    ready = tmp_path / "ready"
    write_module(
        code_dir,
        "monitor",
        f"""
        import time
        from sfly import Context

        def watch(ctx: Context) -> None:
            open({str(ready)!r}, "w").close()
            time.sleep(60)  # 被终止时停在这一行
        """,
    )
    sleep_line = (code_dir / "monitor.py").read_text().splitlines().index(
        "    time.sleep(60)  # 被终止时停在这一行"
    ) + 1

    run = terminate(tmp_path, code_dir, "monitor:watch", ready)

    # 标准错误来源的日志是 ERROR 级：不写任何东西，更不写堆栈；事件管道里只有一行 INFO，不是 WARN。
    assert run.stderr == ""
    assert run.returncode == 1
    [event] = events_of(tmp_path)
    assert (event["type"], event["level"]) == ("log", "info")
    assert event["message"] == f"任务被终止（SIGTERM），执行到 monitor.watch 第 {sleep_line} 行"
    assert "\n" not in event["message"]
    # 结果文件不变：读取端按取消、超时处理时不看它，节点自己被别的方式终止时它仍然说明原因。
    assert run.output is not None
    assert run.output["status"] == "failed"
    assert run.output["error"]["type"] == "Cancelled"


def test_the_place_a_terminated_node_stopped_at_is_the_node_code_not_the_sdk(
    tmp_path: Path, code_dir: Path
) -> None:
    # 停在 SDK 里（这里是 ctx.agent 的等待、下载产物之类的调用）时，报的是调用它的节点代码那一行。
    ready = tmp_path / "ready"
    write_module(
        code_dir,
        "helper",
        f"""
        import time

        def nap() -> None:
            open({str(ready)!r}, "w").close()
            time.sleep(60)
        """,
    )
    write_module(
        code_dir,
        "outer",
        """
        import helper

        def run() -> None:
            helper.nap()
        """,
    )

    terminate(tmp_path, code_dir, "outer:run", ready)

    [event] = events_of(tmp_path)
    assert event["level"] == "info"
    assert event["message"].startswith("任务被终止（SIGTERM），执行到 helper.nap 第 ")


def test_a_cancelled_raised_by_the_node_itself_is_also_quiet(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "giveup",
        """
        from sfly import Cancelled

        def stop() -> None:
            raise Cancelled("下载被取消")
        """,
    )

    run = execute(tmp_path, code_dir, "giveup:stop")

    assert run.returncode == 1
    assert run.stderr == ""
    [event] = events_of(tmp_path)
    assert (event["level"], event["message"]) == ("info", "下载被取消，执行到 giveup.stop 第 5 行")


def test_a_cancelled_that_nobody_catches_in_a_background_thread_is_quiet_too(
    tmp_path: Path, code_dir: Path
) -> None:
    """取消或超时进入收尾时，后台线程里正在进行的调用抛 `Cancelled`，节点没有接住：和主线程一样是
    正常终止，只在事件管道里留一行 INFO，标准错误里没有 ERROR 级的堆栈（#678）。"""
    write_module(
        code_dir,
        "bgcancel",
        """
        import threading
        from sfly import Cancelled

        def work() -> dict:
            def waiting() -> None:
                raise Cancelled("任务正在收尾，调用已放弃")

            thread = threading.Thread(target=waiting, name="bg-wait")
            thread.start()
            thread.join()
            return {"done": True}
        """,
    )

    run = execute(tmp_path, code_dir, "bgcancel:work")

    assert run.returncode == 0
    assert run.stderr == ""
    infos = [e for e in events_of(tmp_path) if e.get("level") == "info"]
    assert [e["message"] for e in infos] == [
        "后台线程 bg-wait：任务正在收尾，调用已放弃，执行到 bgcancel.work.<locals>.waiting 第 7 行"
    ]


def test_any_other_exception_in_a_background_thread_still_writes_its_stack(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "bgerror",
        """
        import threading

        def work() -> dict:
            def broken() -> None:
                raise ValueError("后台线程自己的错")

            thread = threading.Thread(target=broken, name="bg-broken")
            thread.start()
            thread.join()
            return {}
        """,
    )

    run = execute(tmp_path, code_dir, "bgerror:work")

    assert run.returncode == 0
    assert "Exception in thread bg-broken" in run.stderr
    assert "ValueError: 后台线程自己的错" in run.stderr
    # 没有被当作正常终止：事件管道里没有 INFO（节点没有写过日志，事件文件可能都没有）。
    events = tmp_path / "work" / "events.jsonl"
    assert not events.exists() or [e for e in events_of(tmp_path) if e.get("level") == "info"] == []


def test_cleanup_after_cancelled_and_the_nodes_own_logs_are_not_affected(
    tmp_path: Path, code_dir: Path
) -> None:
    ready = tmp_path / "ready"
    write_module(
        code_dir,
        "tidy",
        f"""
        import time
        from sfly import Cancelled, Context

        def watch(ctx: Context) -> dict:
            open({str(ready)!r}, "w").close()
            try:
                time.sleep(60)
            except Cancelled:
                ctx.log.info("收尾：关闭文件")
                ctx.log.error("节点自己写的错误")
                return {{"cleaned": True}}
            return {{}}
        """,
    )

    run = terminate(tmp_path, code_dir, "tidy:watch", ready)

    # 节点自己接住了 Cancelled，正常收尾返回：成功，日志原样，执行器不再多写什么。
    assert run.returncode == 0, run.stderr
    assert run.output == {"status": "success", "outputs": {"cleaned": True}}
    assert [(e["level"], e["message"]) for e in events_of(tmp_path)] == [
        ("info", "收尾：关闭文件"),
        ("error", "节点自己写的错误"),
    ]


#: 节点里被打断的那一行的标记：期望的行号从源码里按它找，不写死。
STOPPED_HERE = "# 停在这一行"


def marked_line(code_dir: Path, module: str, marker: str = STOPPED_HERE) -> int:
    lines = (code_dir / f"{module}.py").read_text(encoding="utf-8").splitlines()
    return next(i for i, line in enumerate(lines, 1) if marker in line)


#: 节点停在标准库里的各种等待：每个写法都在同一行先写出 ready 文件再开始等待，被打断时无论
#: 停在这一行的哪个位置，节点代码这一帧报的行号都相同。第二列是节点模块的导入和准备工作。
STDLIB_WAITS = {
    "Event.wait": ("import threading", "threading.Event().wait(60)"),
    "subprocess.run": (
        # 子进程不继承标准输入输出：被终止时恰好落在创建子进程的中途，它没有被杀掉，
        # 仍持有管道的话测试要等到它结束才读得到执行器的退出。
        "import subprocess, sys\n"
        "null = subprocess.DEVNULL\n"
        "QUIET = dict(stdin=null, stdout=null, stderr=null)",
        'subprocess.run([sys.executable, "-c", "import time; time.sleep(10)"], **QUIET)',
    ),
    "Thread.join": (
        "import threading, time\n"
        "t = threading.Thread(target=time.sleep, args=(60,), daemon=True)\n"
        "t.start()",
        "t.join()",
    ),
    "asyncio.run": (
        "import asyncio\n\n"
        "async def main():\n"
        "    # 事件循环在等待时才写出 ready：节点这一帧不在被打断的栈上\n"
        "    loop = asyncio.get_running_loop()\n"
        "    loop.call_later(0.1, lambda: open(READY, 'w').close())\n"
        "    await asyncio.sleep(60)",
        "asyncio.run(main())",
    ),
}


@pytest.mark.parametrize("wait", STDLIB_WAITS, ids=list(STDLIB_WAITS))
def test_stopped_inside_the_standard_library_reports_the_node_line_that_called_it(
    tmp_path: Path, code_dir: Path, wait: str
) -> None:
    ready = tmp_path / "ready"
    setup, statement = STDLIB_WAITS[wait]
    # asyncio 的节点代码在协程里写 ready，其余在等待的同一行写。
    touch = "" if wait == "asyncio.run" else "open(READY, 'w').close(); "
    write_module(
        code_dir,
        "waiter",
        f"READY = {str(ready)!r}\n{setup}\n\n\ndef watch() -> None:\n"
        f"    {touch}{statement}  {STOPPED_HERE}\n",
    )

    run = terminate(tmp_path, code_dir, "waiter:watch", ready)

    [event] = events_of(tmp_path)
    assert event["level"] == "info"
    assert event["message"] == (
        f"任务被终止（SIGTERM），执行到 waiter.watch 第 {marked_line(code_dir, 'waiter')} 行"
    )
    assert run.stderr == ""


def test_stopped_inside_a_third_party_library_reports_the_place_in_the_library(
    tmp_path: Path, code_dir: Path
) -> None:
    # 节点包自己可能装在 site-packages 里：那里的帧不跳过，停在第三方库里时写的是库里的位置。
    # 这里用一个假的「第三方库」放在名为 site-packages 的目录里。
    ready = tmp_path / "ready"
    library = code_dir / "site-packages"
    library.mkdir()
    (library / "thirdparty.py").write_text(
        f"import threading\n\n\ndef wait_for_it() -> None:\n"
        f"    open({str(ready)!r}, 'w').close(); threading.Event().wait(60)  {STOPPED_HERE}\n",
        encoding="utf-8",
    )
    write_module(
        code_dir,
        "usesit",
        """
        import sys
        sys.path.insert(0, __file__.rsplit("/", 1)[0] + "/site-packages")
        import thirdparty

        def watch() -> None:
            thirdparty.wait_for_it()
        """,
    )

    terminate(tmp_path, code_dir, "usesit:watch", ready)

    [event] = events_of(tmp_path)
    line = marked_line(code_dir / "site-packages", "thirdparty")
    assert event["message"] == f"任务被终止（SIGTERM），执行到 thirdparty.wait_for_it 第 {line} 行"


CALLED_HERE = "# 在这一行调用内部函数"


def fake_sfly_std(code_dir: Path, ready: Path, *, editable: bool = False) -> Path:
    """一个假的 `sfly_std`，结构和真的一样：公开函数 `wait_for_port` 再调内部函数 `_wait` 去等，
    里面调到它依赖的第三方库 `thirdlib`（真的会调到 `psutil`）。第三方库总在名为 site-packages 的
    目录里；
    `sfly_std` 默认也装在那里（Agent 上用 wheel 装的样子），`editable=True` 时放在普通目录里
    （可编辑安装，本仓库的 `std/tests` 和开发文档的示例是这样跑的）。返回放 `sfly_std` 的目录。"""
    site = code_dir / "site-packages"
    site.mkdir(exist_ok=True)
    (site / "thirdlib.py").write_text(
        "import threading\n\n\ndef block() -> None:\n"
        f"    open({str(ready)!r}, 'w').close(); threading.Event().wait(60)  {STOPPED_HERE}\n",
        encoding="utf-8",
    )
    library = code_dir / "editable" if editable else site
    package = library / "sfly_std"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("", encoding="utf-8")
    (package / "waiting.py").write_text(
        "import thirdlib\n\n\ndef _wait() -> None:\n    thirdlib.block()\n\n\n"
        f"def wait_for_port() -> None:\n    _wait()  {CALLED_HERE}\n",
        encoding="utf-8",
    )
    return library


def business_node(code_dir: Path, library: Path, body: str) -> None:
    """业务节点模块 `business`：导入路径里加上假的 `sfly_std` 和第三方库，`check()` 是 `body`。"""
    write_module(
        code_dir,
        "business",
        f"""
        import sys
        sys.path[:0] = [{str(library)!r}, {str(code_dir / "site-packages")!r}]
        from sfly_std.waiting import wait_for_port

        {body}
        """,
    )


@pytest.mark.parametrize("editable", [False, True], ids=["site-packages", "editable"])
def test_stopped_inside_a_standard_package_helper_reports_the_node_line_that_called_it(
    tmp_path: Path, code_dir: Path, editable: bool
) -> None:
    # #568：业务节点调用标准节点包（`sfly_std`）的辅助函数时被终止：「执行到哪」是业务节点里调用它的
    # 那一行，用户直接调用的那个辅助函数（`wait_for_port`，不是它里面再调的内部函数）写在后面
    # 作补充。
    # 辅助函数调到的第三方库（真的会调到 `psutil`）也算辅助函数内部，不会让位置变成库里的。
    ready = tmp_path / "ready"
    library = fake_sfly_std(code_dir, ready, editable=editable)
    business_node(
        code_dir,
        library,
        f"def check() -> None:\n            wait_for_port()  {STOPPED_HERE}",
    )

    run = terminate(tmp_path, code_dir, "business:check", ready)

    [event] = events_of(tmp_path)
    called = marked_line(library / "sfly_std", "waiting", CALLED_HERE)
    assert event["message"] == (
        f"任务被终止（SIGTERM），执行到 business.check 第 {marked_line(code_dir, 'business')} 行"
        f"（正在 sfly_std.waiting.wait_for_port 第 {called} 行）"
    )
    assert run.stderr == ""


def test_the_standard_nodes_themselves_still_report_the_place_inside_the_package(
    tmp_path: Path, code_dir: Path
) -> None:
    # 节点自己就是 `sfly_std` 里的节点（`shell` 这类）：它们的代码就在包里，位置仍然指向包里，
    # 没有补充。
    ready = tmp_path / "ready"
    package = code_dir / "site-packages" / "sfly_std"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("", encoding="utf-8")
    (package / "commands.py").write_text(
        "import threading\n\n\ndef run_command() -> None:\n"
        f"    open({str(ready)!r}, 'w').close(); threading.Event().wait(60)  {STOPPED_HERE}\n",
        encoding="utf-8",
    )
    (package / "shell.py").write_text(
        "from sfly_std.commands import run_command\n\n\ndef shell() -> None:\n    run_command()\n",
        encoding="utf-8",
    )

    run = terminate(
        tmp_path, code_dir, "sfly_std.shell:shell", ready, extra_path=code_dir / "site-packages"
    )

    [event] = events_of(tmp_path)
    inner = marked_line(package, "commands")
    assert event["message"] == (
        f"任务被终止（SIGTERM），执行到 sfly_std.commands.run_command 第 {inner} 行"
    )
    assert run.stderr == ""


def test_a_callback_the_user_passes_to_a_helper_reports_the_callback_line(
    tmp_path: Path, code_dir: Path
) -> None:
    # 用户把回调传给辅助函数（`poll_until(lambda: …)`）：回调是节点自己的代码，被终止时停在回调里，
    # 报回调那一行，不会因为栈里有 `sfly_std` 的帧就被跳过。
    ready = tmp_path / "ready"
    library = fake_sfly_std(code_dir, ready)
    (library / "sfly_std" / "polling.py").write_text(
        "def poll_until(check) -> None:\n    check()\n", encoding="utf-8"
    )
    write_module(
        code_dir,
        "business",
        f"""
        import sys, threading
        sys.path[:0] = [{str(library)!r}, {str(code_dir / "site-packages")!r}]
        from sfly_std.polling import poll_until

        def wait_a_bit() -> None:
            open({str(ready)!r}, "w").close(); threading.Event().wait(60)  {STOPPED_HERE}

        def check() -> None:
            poll_until(wait_a_bit)
        """,
    )

    run = terminate(tmp_path, code_dir, "business:check", ready)

    [event] = events_of(tmp_path)
    assert event["message"] == (
        "任务被终止（SIGTERM），执行到 business.wait_a_bit "
        f"第 {marked_line(code_dir, 'business')} 行"
    )
    assert run.stderr == ""


def test_the_package_in_task_json_tells_the_nodes_own_modules_from_the_libraries_beside_them(
    tmp_path: Path, code_dir: Path
) -> None:
    # 节点包装进来的顶层模块不止入口模块的那一个（`helpers`）：用户直接传给辅助函数的回调在
    # `helpers` 里，靠 task.json 的 `package`（发行版）才认得出它是节点自己的代码，被终止时报回调
    # 那一行。执行器不把 `package` 传下去的话，`helpers` 在 site-packages 里被当成第三方库，位置
    # 落回业务节点调用辅助函数的那一行。
    ready = tmp_path / "ready"
    library = fake_sfly_std(code_dir, ready)
    (library / "sfly_std" / "polling.py").write_text(
        "def poll_until(check) -> None:\n    check()\n", encoding="utf-8"
    )
    site = code_dir / "site-packages"
    (site / "helpers.py").write_text(
        "import threading\n\n\ndef wait_a_bit(ready) -> None:\n"
        f"    open(ready, 'w').close(); threading.Event().wait(60)  {STOPPED_HERE}\n",
        encoding="utf-8",
    )
    dist = site / "my_pkg-1.0.dist-info"
    dist.mkdir()
    (dist / "METADATA").write_text("Metadata-Version: 2.1\nName: my-pkg\nVersion: 1.0\n")
    (dist / "top_level.txt").write_text("business\nhelpers\n")
    write_module(
        code_dir,
        "business",
        f"""
        import functools, sys
        sys.path[:0] = [{str(library)!r}, {str(site)!r}]
        import helpers
        from sfly_std.polling import poll_until

        def check() -> None:
            poll_until(functools.partial(helpers.wait_a_bit, {str(ready)!r}))
        """,
    )

    run = terminate(tmp_path, code_dir, "business:check", ready, task_fields={"package": "my-pkg"})

    [event] = events_of(tmp_path)
    assert event["message"] == (
        f"任务被终止（SIGTERM），执行到 helpers.wait_a_bit 第 {marked_line(site, 'helpers')} 行"
    )
    assert run.stderr == ""
