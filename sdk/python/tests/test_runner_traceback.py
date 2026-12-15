"""节点失败时的堆栈：从节点代码开始、给出出错的位置；语法错误与导入错误报在哪里（#471）。
共用的 `failed`、`raised_line`、`frame_files` 在 runner_protocol.py。"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

import pytest
from runner_protocol import (
    RAISED_HERE,
    SDK_SRC,
    events_of,
    failed,
    frame_files,
    raised_line,
    write_module,
)

from sfly import runner

# ---- 节点失败：堆栈从节点代码开始，给出出错的位置（#471） ----


def test_a_node_raising_directly_gets_a_traceback_that_starts_in_the_node_and_the_line(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "direct",
        f"""
        def work(x: str = "a") -> dict:
            raise ValueError("坏了")  {RAISED_HERE}
        """,
    )

    run, error = failed(tmp_path, code_dir, "direct:work")

    line = raised_line(code_dir, "direct")
    assert error["location"] == f"direct.work 第 {line} 行"
    assert error["message"] == "ValueError: 坏了"
    # 堆栈第一帧就是节点代码，没有执行器的帧。
    assert frame_files(error["traceback"]) == [str(code_dir / "direct.py")]
    assert error["traceback"].rstrip().endswith("ValueError: 坏了")
    assert "runner.py" not in error["traceback"]
    # 日志里：标准错误是同一份堆栈，之前先写一行出错的位置（ERROR 级，来源 sdk）：
    # `sfly run logs --failed` 只看日志也看得到，不用翻堆栈。
    assert run.stderr == error["traceback"]
    [event] = events_of(tmp_path)
    assert (event["type"], event["level"]) == ("log", "error")
    assert event["message"] == f"出错位置：direct.work 第 {line} 行"


def test_an_exception_raised_in_a_helper_module_reports_the_helper_line(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "helpers",
        f"""
        def parse(text: str) -> int:
            return int(text)  {RAISED_HERE}
        """,
    )
    write_module(
        code_dir,
        "usehelper",
        """
        import helpers

        def work() -> dict:
            return {"n": helpers.parse("x")}
        """,
    )

    _, error = failed(tmp_path, code_dir, "usehelper:work")

    assert error["location"] == f"helpers.parse 第 {raised_line(code_dir, 'helpers')} 行"
    assert frame_files(error["traceback"]) == [
        str(code_dir / "usehelper.py"),
        str(code_dir / "helpers.py"),
    ]


def test_an_exception_raised_by_the_sdk_reports_the_node_line_and_keeps_the_sdk_frames(
    tmp_path: Path, code_dir: Path
) -> None:
    # 异常是在 SDK 里抛出的（这里是 ctx.notify 的参数不对）：位置是调用它的那一行节点代码，
    # 节点代码之后的 SDK 帧留着，它们说明是哪一次调用失败。
    write_module(
        code_dir,
        "usesdk",
        f"""
        from sfly import Context

        def work(ctx: Context) -> dict:
            ctx.notify(5, "x")  {RAISED_HERE}
            return {{}}
        """,
    )

    _, error = failed(tmp_path, code_dir, "usesdk:work")

    assert error["location"] == f"usesdk.work 第 {raised_line(code_dir, 'usesdk')} 行"
    files = frame_files(error["traceback"])
    assert files[0] == str(code_dir / "usesdk.py")
    assert [Path(f).name for f in files[1:]] == ["context.py"]
    assert "runner.py" not in error["traceback"]


def test_an_exception_raised_in_a_third_party_library_reports_the_node_line_that_called_it(
    tmp_path: Path, code_dir: Path
) -> None:
    # 异常从第三方库里抛出时，位置是调用它的那一行节点代码：失败时人要改的是自己的代码。
    # 和被终止时不同（那里停在第三方库里就报库里的位置）。库的帧在堆栈里照常保留。
    library = code_dir / "site-packages"
    library.mkdir()
    (library / "thirdparty.py").write_text(
        f"def fetch() -> None:\n    raise OSError('连不上')  {RAISED_HERE}\n", encoding="utf-8"
    )
    write_module(
        code_dir,
        "uselib",
        f"""
        import sys
        sys.path.insert(0, __file__.rsplit("/", 1)[0] + "/site-packages")
        import thirdparty

        def work() -> dict:
            thirdparty.fetch()  {RAISED_HERE}
            return {{}}
        """,
    )

    _, error = failed(tmp_path, code_dir, "uselib:work")

    assert error["location"] == f"uselib.work 第 {raised_line(code_dir, 'uselib')} 行"
    assert frame_files(error["traceback"]) == [
        str(code_dir / "uselib.py"),
        str(library / "thirdparty.py"),
    ]


@pytest.mark.parametrize("editable", [False, True], ids=["site-packages", "editable"])
def test_an_exception_raised_in_a_standard_package_helper_reports_the_node_line_that_called_it(
    tmp_path: Path, code_dir: Path, editable: bool
) -> None:
    # #568：出错的位置也是业务节点里调用辅助函数的那一行，不是 `sfly_std` 内部，不管它装在哪里：
    # 装进 site-packages（Agent 上）和可编辑安装（本仓库的 `std/tests`、开发文档的示例）用同一个判断
    # （被终止时的「执行到哪」也是它），不会一个跳过 `sfly_std`、一个不跳过。堆栈里辅助函数的帧
    # 照常保留。
    library = code_dir / "editable" if editable else code_dir / "site-packages"
    package = library / "sfly_std"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("", encoding="utf-8")
    (package / "waiting.py").write_text(
        f"def wait_for_port() -> None:\n    raise TimeoutError('等不到')  {RAISED_HERE}\n",
        encoding="utf-8",
    )
    write_module(
        code_dir,
        "business",
        f"""
        import sys
        sys.path.insert(0, {str(library)!r})
        from sfly_std.waiting import wait_for_port

        def check() -> dict:
            wait_for_port()  {RAISED_HERE}
            return {{}}
        """,
    )

    _, error = failed(tmp_path, code_dir, "business:check")

    assert error["location"] == f"business.check 第 {raised_line(code_dir, 'business')} 行"
    assert frame_files(error["traceback"]) == [
        str(code_dir / "business.py"),
        str(package / "waiting.py"),
    ]


@pytest.fixture
def installed_package(tmp_path: Path) -> Path:
    """装在 site-packages 里的节点包 mypkg 和同一目录里的第三方库 otherlib（Agent 的共享 venv）。"""
    site = tmp_path / "venv" / "site-packages"
    package = site / "mypkg"
    package.mkdir(parents=True)
    (package / "__init__.py").write_text("", encoding="utf-8")
    (package / "util.py").write_text(
        f"def check() -> None:\n    raise ValueError('不合格')  {RAISED_HERE}\n", encoding="utf-8"
    )
    (package / "nodes.py").write_text(
        "import otherlib\n"
        "from mypkg import util\n\n\n"
        "def use_util() -> dict:\n    util.check()\n    return {}\n\n\n"
        f"def use_lib() -> dict:\n    otherlib.fetch()  {RAISED_HERE}\n    return {{}}\n",
        encoding="utf-8",
    )
    (site / "otherlib.py").write_text(
        f"def fetch() -> None:\n    raise OSError('连不上')  {RAISED_HERE}\n", encoding="utf-8"
    )
    return site


def test_a_node_package_in_site_packages_is_told_apart_from_the_libraries_beside_it(
    tmp_path: Path, code_dir: Path, installed_package: Path
) -> None:
    # 入口模块所在顶层包里的帧是节点自己的代码，哪怕装在 site-packages 里；同目录的其他库不是。
    env: dict[str, str | None] = {
        "PYTHONPATH": os.pathsep.join([str(SDK_SRC), str(installed_package)])
    }

    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    _, own = failed(tmp_path / "a", code_dir, "mypkg.nodes:use_util", env)
    _, lib = failed(tmp_path / "b", code_dir, "mypkg.nodes:use_lib", env)

    util_line = raised_line(installed_package / "mypkg", "util")
    assert own["location"] == f"mypkg.util.check 第 {util_line} 行"
    nodes_line = raised_line(installed_package / "mypkg", "nodes")
    assert lib["location"] == f"mypkg.nodes.use_lib 第 {nodes_line} 行"


def test_the_package_a_node_belongs_to_decides_which_top_level_modules_are_its_own(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # 节点包装进来的顶层模块不止入口模块的那一个时，按发行版找出全部（`task.json` 的 `package`）。
    from importlib import metadata

    monkeypatch.setattr(
        metadata,
        "packages_distributions",
        lambda: {"mypkg": ["my-pkg"], "helpers": ["My_Pkg"], "requests": ["requests"]},
    )

    assert runner._node_packages("mypkg.nodes:work", "my.pkg") == {"mypkg", "helpers"}
    assert runner._node_packages("mypkg.nodes:work", None) == {"mypkg"}
    assert runner._node_packages("plain:work", "unknown") == {"plain"}


def test_a_syntax_error_in_the_node_module_reports_the_file_and_line_and_no_executor_frames(
    tmp_path: Path, code_dir: Path
) -> None:
    (code_dir / "broken.py").write_text("def work():\n    return (1 +\n", encoding="utf-8")

    _, error = failed(tmp_path, code_dir, "broken:work")

    assert error["location"] == "broken 第 2 行"
    assert error["type"] == "SyntaxError"
    assert "runner.py" not in error["traceback"]
    assert error["traceback"].rstrip().endswith("SyntaxError: '(' was never closed")


def test_a_syntax_error_in_a_helper_imported_by_the_node_module_reports_the_helper(
    tmp_path: Path, code_dir: Path
) -> None:
    (code_dir / "badhelper.py").write_text("x = =\n", encoding="utf-8")
    write_module(
        code_dir, "needshelper", "import badhelper\n\ndef work() -> dict:\n    return {}\n"
    )

    _, error = failed(tmp_path, code_dir, "needshelper:work")

    assert error["location"] == "badhelper 第 1 行"


@pytest.fixture
def broken_packages(tmp_path: Path) -> Path:
    """site-packages 里的节点包（语法错误在包的 `__init__.py`、在子模块里）和一个第三方库。"""
    site = tmp_path / "venv" / "site-packages"
    for name in ("syntaxinit", "syntaxsub"):
        (site / name).mkdir(parents=True)
    (site / "syntaxinit" / "__init__.py").write_text("def work():\n    return (1 +\n", "utf-8")
    (site / "syntaxsub" / "__init__.py").write_text("", encoding="utf-8")
    (site / "syntaxsub" / "broken.py").write_text("x = 1\ny = =\n", encoding="utf-8")
    (site / "syntaxsub" / "nodes.py").write_text(
        "from syntaxsub import broken\n\n\ndef work() -> dict:\n    return {}\n", encoding="utf-8"
    )
    (site / "badlib.py").write_text("z = =\n", encoding="utf-8")
    return site


def test_a_syntax_error_in_a_node_package_in_site_packages_reports_the_module_and_line(
    tmp_path: Path, code_dir: Path, broken_packages: Path
) -> None:
    """节点包装在 Agent 的共享 venv 里时，导入时的语法错误也取得到位置（#471）：文件名去掉扩展名
    不是顶层包名，要按路径判断；包里的子模块写模块名，分得清是哪个 `__init__.py`。"""
    env: dict[str, str | None] = {
        "PYTHONPATH": os.pathsep.join([str(SDK_SRC), str(broken_packages)])
    }
    for index, (entry, place) in enumerate(
        [
            ("syntaxinit:work", "syntaxinit 第 2 行"),
            ("syntaxsub.nodes:work", "syntaxsub.broken 第 2 行"),
        ]
    ):
        (tmp_path / str(index)).mkdir()

        _, error = failed(tmp_path / str(index), code_dir, entry, env)

        assert error["type"] == "SyntaxError"
        assert error["location"] == place


def test_a_syntax_error_in_a_library_beside_the_node_package_reports_the_import_line(
    tmp_path: Path, code_dir: Path, broken_packages: Path
) -> None:
    write_module(
        code_dir,
        "usebadlib",
        f"""
        import badlib  {RAISED_HERE}

        def work() -> dict:
            return {{}}
        """,
    )
    env: dict[str, str | None] = {
        "PYTHONPATH": os.pathsep.join([str(SDK_SRC), str(code_dir), str(broken_packages)])
    }

    _, error = failed(tmp_path, code_dir, "usebadlib:work", env)

    # 第三方库里的语法错误不是节点代码：位置是节点里导入它的那一行。
    assert error["location"] == f"usebadlib 第 {raised_line(code_dir, 'usebadlib')} 行"


def test_a_syntax_error_in_a_package_in_the_source_directory_reports_the_module_and_line(
    tmp_path: Path, code_dir: Path
) -> None:
    (code_dir / "srcpkg").mkdir()
    (code_dir / "srcpkg" / "__init__.py").write_text("", encoding="utf-8")
    (code_dir / "srcpkg" / "broken.py").write_text("y = =\n", encoding="utf-8")
    write_module(
        code_dir, "usesrcpkg", "from srcpkg import broken\n\n\ndef work() -> dict:\n    return {}\n"
    )

    _, error = failed(tmp_path, code_dir, "usesrcpkg:work")

    assert error["location"] == "srcpkg.broken 第 1 行"


def test_an_import_error_in_the_node_module_reports_the_import_line(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "needslib",
        f"""
        import not_installed_anywhere  {RAISED_HERE}

        def work() -> dict:
            return {{}}
        """,
    )

    _, error = failed(tmp_path, code_dir, "needslib:work")

    assert error["location"] == f"needslib 第 {raised_line(code_dir, 'needslib')} 行"
    assert error["type"] == "ModuleNotFoundError"
    # 堆栈从节点模块导入出错的那一行开始。
    assert frame_files(error["traceback"])[0] == str(code_dir / "needslib.py")
    assert "runner.py" not in error["traceback"]


def test_an_entry_module_that_does_not_exist_has_no_location_and_no_frames_at_all(
    tmp_path: Path, code_dir: Path
) -> None:
    _, error = failed(tmp_path, code_dir, "missing_module:work")

    assert "location" not in error
    assert error["traceback"] == "ModuleNotFoundError: No module named 'missing_module'\n"


def test_an_async_node_reports_the_line_inside_the_coroutine(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "asyncnode",
        f"""
        import asyncio

        async def fetch() -> None:
            await asyncio.sleep(0)
            raise TimeoutError("超时")  {RAISED_HERE}

        def work() -> dict:
            asyncio.run(fetch())
            return {{}}
        """,
    )

    _, error = failed(tmp_path, code_dir, "asyncnode:work")

    assert error["location"] == f"asyncnode.fetch 第 {raised_line(code_dir, 'asyncnode')} 行"
    # 中间的标准库帧（asyncio.run）保留，只去开头的执行器帧。
    files = frame_files(error["traceback"])
    assert files[0] == str(code_dir / "asyncnode.py")
    assert any(Path(f).name == "runners.py" for f in files)


def test_an_exception_chain_keeps_every_part_and_the_location_is_the_last_raise(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "chained",
        f"""
        def lookup(key: str) -> int:
            return {{}}[key]  # 先抛出的

        def work() -> dict:
            try:
                lookup("k")
            except KeyError as error:
                raise RuntimeError("查不到") from error  {RAISED_HERE}
        """,
    )

    _, error = failed(tmp_path, code_dir, "chained:work")

    assert error["location"] == f"chained.work 第 {raised_line(code_dir, 'chained')} 行"
    traceback_text = error["traceback"]
    assert "The above exception was the direct cause of the following exception:" in traceback_text
    # 链上每一段都从节点代码开始。
    assert "runner.py" not in traceback_text
    assert traceback_text.count("Traceback (most recent call last):") == 2
    assert traceback_text.index("KeyError: 'k'") < traceback_text.index("RuntimeError: 查不到")


def test_an_error_raised_while_handling_another_one_is_also_cut_from_the_node(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "handling",
        f"""
        def work() -> dict:
            try:
                {{}}["k"]
            except KeyError:
                raise RuntimeError("处理时又出错")  {RAISED_HERE}
        """,
    )

    _, error = failed(tmp_path, code_dir, "handling:work")

    assert (
        "During handling of the above exception, another exception occurred:" in error["traceback"]
    )
    assert "runner.py" not in error["traceback"]
    assert error["location"] == f"handling.work 第 {raised_line(code_dir, 'handling')} 行"


@pytest.mark.skipif(sys.version_info < (3, 11), reason="TaskGroup 和异常组从 Python 3.11 起有")
@pytest.mark.parametrize("nested", [False, True], ids=["one group", "nested groups"])
def test_a_failure_in_a_task_group_reports_the_line_in_the_child_task(
    tmp_path: Path, code_dir: Path, nested: bool
) -> None:
    # `async with asyncio.TaskGroup()` 里的子任务抛出，外面收到的是异常组，它自己的栈停在
    # `async with` 那一行；位置要取第一个子异常里出错的那一行（嵌套的异常组一直往下取）。
    wrapper = (
        "    async with asyncio.TaskGroup() as outer:\n        outer.create_task(inner())\n"
        if nested
        else "    await inner()\n"
    )
    write_module(
        code_dir,
        "groupnode",
        "import asyncio\n\n\n"
        f"async def child() -> None:\n    raise ValueError('子任务出错')  {RAISED_HERE}\n\n\n"
        "async def inner() -> None:\n"
        "    async with asyncio.TaskGroup() as group:\n        group.create_task(child())\n\n\n"
        f"async def main() -> None:\n{wrapper}\n\n"
        "def work() -> dict:\n    asyncio.run(main())\n    return {}\n",
    )

    _, error = failed(tmp_path, code_dir, "groupnode:work")

    assert error["type"] in ("ExceptionGroup", "BaseExceptionGroup")
    assert error["location"] == f"groupnode.child 第 {raised_line(code_dir, 'groupnode')} 行"


def test_a_generated_frame_without_a_file_does_not_hide_the_node_line_that_called_it(
    tmp_path: Path, code_dir: Path
) -> None:
    # 冻结的 dataclass 被赋值时，抛出的是 dataclass 生成的 `__setattr__`（文件名是 `<string>`），
    # 没有任何文件里有那一行：位置是调用它的节点代码那一行。
    write_module(
        code_dir,
        "frozennode",
        f"""
        import dataclasses

        @dataclasses.dataclass(frozen=True)
        class Point:
            x: int

        def work() -> dict:
            point = Point(1)
            point.x = 2  {RAISED_HERE}
            return {{}}
        """,
    )

    _, error = failed(tmp_path, code_dir, "frozennode:work")

    assert error["type"] == "FrozenInstanceError"
    assert error["location"] == f"frozennode.work 第 {raised_line(code_dir, 'frozennode')} 行"


def test_a_function_built_with_exec_reports_the_node_line_that_called_it(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(
        code_dir,
        "execnode",
        f"""
        namespace: dict = {{}}
        exec("def f():\\n    raise ValueError('x')\\n", namespace)

        def work() -> dict:
            namespace["f"]()  {RAISED_HERE}
            return {{}}
        """,
    )

    _, error = failed(tmp_path, code_dir, "execnode:work")

    assert error["location"] == f"execnode.work 第 {raised_line(code_dir, 'execnode')} 行"


def test_when_every_node_frame_has_no_file_the_innermost_one_is_reported(
    tmp_path: Path, code_dir: Path
) -> None:
    # 入口函数本身就是 exec 出来的：栈里只有没有文件名的节点帧，退回到它。
    write_module(
        code_dir,
        "allexec",
        """
        exec("def work():\\n    raise ValueError('x')\\n")
        """,
    )

    _, error = failed(tmp_path, code_dir, "allexec:work")

    assert error["location"] == "allexec.work 第 2 行"


def test_an_error_the_executor_itself_raises_keeps_the_whole_traceback_and_has_no_location(
    tmp_path: Path, code_dir: Path
) -> None:
    write_module(code_dir, "badreturn", "def work():\n    return [1]\n")

    _, error = failed(tmp_path, code_dir, "badreturn:work")

    assert error["type"] == "NodeOutputError"
    assert "location" not in error
    # 栈里没有节点代码：看不出是不是 SDK 自己的问题，原样保留。
    assert "runner.py" in error["traceback"]


def test_failing_to_work_out_the_location_does_not_lose_the_failure(
    tmp_path: Path, code_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_module(code_dir, "plainfail", "def work() -> dict:\n    raise ValueError('坏了')\n")

    def broken(*args: Any, **kwargs: Any) -> None:
        raise RuntimeError("取位置时出错")

    monkeypatch.setattr(runner, "_failed_at", broken)
    task = {"entry": "plainfail:work", "inputs": {}}
    monkeypatch.syspath_prepend(str(code_dir))

    code, text = runner.run(task)

    error = json.loads(text)["error"]
    assert code == 1
    assert error["message"] == "ValueError: 坏了"
    assert "location" not in error
    # 位置取不到时堆栈仍是节点的，不是取位置时出的那个错：失败的原因还在，
    # 堆栈里没有取位置出的错，也没有「During handling」那一段。
    assert "ValueError: 坏了" in error["traceback"]
    assert error["traceback"].rstrip().endswith("ValueError: 坏了")
    assert "取位置时出错" not in error["traceback"]
    assert "During handling" not in error["traceback"]
    assert frame_files(error["traceback"]) == [str(code_dir / "plainfail.py")]


def test_failing_to_trim_the_traceback_reports_the_full_traceback_of_the_nodes_error(
    tmp_path: Path, code_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    write_module(code_dir, "plainfail2", "def work() -> dict:\n    raise ValueError('坏了')\n")

    def broken(*args: Any, **kwargs: Any) -> str:
        raise RuntimeError("整理堆栈时出错")

    monkeypatch.setattr(runner, "_format_failure", broken)
    monkeypatch.syspath_prepend(str(code_dir))

    code, text = runner.run({"entry": "plainfail2:work", "inputs": {}})

    error = json.loads(text)["error"]
    assert code == 1
    assert error["message"] == "ValueError: 坏了"
    # 整理不了就用节点的异常完整的堆栈（执行器的帧也在），不是整理时出的那个错。
    assert error["traceback"].rstrip().endswith("ValueError: 坏了")
    assert "整理堆栈时出错" not in error["traceback"]
    assert "During handling" not in error["traceback"]
    # 位置不依赖堆栈的整理，照常写。
    assert error["location"] == "plainfail2.work 第 2 行"
