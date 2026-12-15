"""文档里的 sfly 命令（scripts/doc_commands.py，#415、#1151）：对着命令行的子命令表查，
选项和位置参数按 argparse 里的定义核对。用的是 test_check_doc_references.py 的临时仓库；
临时仓库里放一份小的命令行（`build_parser`、`subcommands` 和 sdk/python/src/sfly/cli/__init__.py
里的同名函数一样用），检查从它取命令表。"""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location(
    "test_check_doc_references", Path(__file__).with_name("test_check_doc_references.py")
)
assert _spec is not None and _spec.loader is not None
base = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(base)
check, put = base.check, base.put

CLI = """import argparse


def build_parser():
    parser = argparse.ArgumentParser(prog="sfly")
    parser.add_argument("--version", action="store_true")
    sub = parser.add_subparsers(dest="command")
    init = sub.add_parser("init")
    init.add_argument("directory", nargs="?")
    init.add_argument("--name")
    init.add_argument("--json", action="store_true")
    publish = sub.add_parser("publish")
    publish.add_argument("path", nargs="?")
    publish.add_argument("--project")
    publish.add_argument("--json", action="store_true")
    dev = sub.add_parser("dev")
    dev.add_argument("package_dir", nargs="?")
    dev.add_argument("--socket")
    debug = sub.add_parser("debug")
    debug.add_argument("node")
    debug.add_argument("--params")
    debug.add_argument("--download", nargs=2)
    sub.add_parser("login")
    run = sub.add_parser("run").add_subparsers(dest="run_command")
    start = run.add_parser("start")
    start.add_argument("scenario")
    start.add_argument("--preset")
    start.add_argument("--param", action="append")
    logs = run.add_parser("logs")
    logs.add_argument("run")
    logs.add_argument("--tail")
    logs.add_argument("--failed", action="store_true")
    cancel = run.add_parser("cancel")
    cancel.add_argument("run")
    cancel.add_argument("--server")
    wait = run.add_parser("wait")
    wait.add_argument("run")
    show = run.add_parser("show")
    show.add_argument("run")
    show.add_argument("--outputs", action="store_true")
    show.add_argument("--node")
    show.add_argument("--json", action="store_true")
    scenario = sub.add_parser("scenario").add_subparsers(dest="scenario_command")
    pull = scenario.add_parser("pull")
    pull.add_argument("scenario")
    pull.add_argument("-o", "--output")
    pull.add_argument("--version")
    push = scenario.add_parser("push")
    push.add_argument("file")
    push.add_argument("--strict", action="store_true")
    edit = scenario.add_parser("edit")
    edit.add_argument("scenario")
    edit_sub = edit.add_subparsers(dest="edit_command")
    edit_add = edit_sub.add_parser("add")
    edit_add.add_argument("type")
    edit_add.add_argument("--after")
    api = sub.add_parser("api")
    api.add_argument("target", nargs="+")
    api.add_argument("--query")
    return parser


def subcommands(parser):
    for action in parser._actions:
        if isinstance(action, argparse._SubParsersAction):
            return dict(action.choices)
    return {}
"""


@pytest.fixture
def repo(tmp_path: Path) -> Path:
    root: Path = base.make_repo(tmp_path)
    put(root, {"sdk/python/src/sfly/__init__.py": "", "sdk/python/src/sfly/cli/__init__.py": CLI})
    return root


def test_sfly_commands_that_exist_pass(repo: Path) -> None:
    put(
        repo,
        {
            "README.md": (
                "`sfly run logs <运行>`、`sfly run wait`；\n"
                "`uv run sfly publish`、`sfly init demo`。\n"
                "sfly 命令行、sfly Agent、sfly 0.5.0；`sfly --version`、`sfly -h`、`sfly run`。\n"
                "`sfly-agent` 和 `/usr/local/bin/sfly` 不是命令；\n"
                "`sfly scenario pull --version 3 demo`。\n"
                "```python\nfrom sfly import node\nimport sfly as s\n```\n"
                "```sh\nsfly scenario push demo\n$ sfly run logs 1\n```\n"
            ),
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_a_command_the_cli_does_not_have_fails_with_the_place_and_the_fix(repo: Path) -> None:
    put(
        repo,
        {
            "README.md": "# sfly\n\n看日志用 `sfly run log <运行>`。\n",
            "docs/guide/scenario.md": "```sh\nsfly scenarios pull demo\n```\n",
        },
    )

    result = check(repo)

    assert result.returncode == 1
    assert "README.md:3: `sfly run log`：log 不是 sfly run 的子命令" in result.stderr
    assert "是不是 sfly run logs？" in result.stderr
    assert "docs/guide/scenario.md:2: `sfly scenarios`：scenarios 不是 sfly 的命令" in result.stderr
    assert "是不是 sfly scenario？" in result.stderr
    assert "scripts/doc-references.allow" in result.stderr


def test_a_sfly_command_can_be_allowed_with_a_reason(repo: Path) -> None:
    put(
        repo,
        {
            "README.md": "下一版加 `sfly project list`。\n",
            "scripts/doc-references.allow": "README.md | sfly project | 下一版才有的命令\n",
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_options_and_positional_arguments_the_cli_has_pass(repo: Path) -> None:
    put(
        repo,
        {
            "README.md": (
                "`sfly run logs <运行> --tail 100 --failed`、`sfly run cancel 运行-1`；\n"
                "`sfly init demo --name 演示 --json`、`sfly publish --project x 节点包`；\n"
                '`sfly debug <节点> --params \'{"name": "世界", "steps": 5}\' '
                "--download a b`；\n"
                "`sfly run show <运行> --outputs --node 链:节点 --json`；\n"
                "`sfly api GET /runs/<运行 id> --query status=running`；\n"
                "`sfly scenario edit 回归 add http-kit/probe --after fetch_data`；\n"
                "`sfly publish [节点包目录或 .sflypkg]`、`sfly init [目录]`。\n"
                "```sh\nsfly run start 演示 --preset 压测 A 集群 --param duration=60\n```\n"
            ),
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_prose_that_merely_mentions_sfly_is_not_a_command(repo: Path) -> None:
    put(
        repo,
        {
            "README.md": (
                "用 sfly CLI 发布；sfly Agent 的版本是 0.5.0；sfly Python 也一样。\n"
                "`sfly {{SFLY_VERSION}}` 是占位；`sfly … --server x` 省掉了中间；\n"
                "`sfly <命令>` 和 `sfly login </dev/tty>` 不是一条完整的命令；\n"
                "看 `sfly run show <运行> --json | jq .id`。\n"
            ),
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr


def test_an_option_the_command_does_not_have_fails_with_the_options_it_has(repo: Path) -> None:
    put(
        repo,
        {
            "README.md": (
                "强制取消：`sfly run cancel --force`。\n`sfly dev --dev-socket /tmp/s 包`。\n"
            ),
        },
    )

    result = check(repo)

    assert result.returncode == 1
    assert "README.md:1: `sfly run cancel --force`：--force 不是 sfly run cancel 的选项" in (
        result.stderr
    )
    assert "选项有：--help、--server。" in result.stderr
    assert (
        "README.md:2: `sfly dev --dev-socket`：--dev-socket 不是 sfly dev 的选项" in result.stderr
    )
    assert "选项有：--help、--socket。" in result.stderr
    assert "scripts/doc-references.allow" in result.stderr


def test_a_command_that_takes_no_options_says_so(repo: Path) -> None:
    put(repo, {"README.md": "`sfly scenario push --strict --json 演示.sflypkg`\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "`sfly scenario push --json`：--json 不是 sfly scenario push 的选项" in result.stderr
    assert "选项有：--help、--strict。" in result.stderr


def test_an_extra_positional_argument_fails(repo: Path) -> None:
    put(repo, {"README.md": "`sfly run logs 1 2`、`sfly init a b`。\n"})

    result = check(repo)

    assert result.returncode == 1
    assert "`sfly run logs 1 2`：2 是多余的参数：sfly run logs 只有 1 个位置参数（run）" in (
        result.stderr
    )
    assert "`sfly init a b`：b 是多余的参数：sfly init 只有 1 个位置参数（directory）" in (
        result.stderr
    )


def test_an_option_that_is_deliberately_ahead_of_the_cli_can_be_allowed(repo: Path) -> None:
    put(
        repo,
        {
            "README.md": "下一版：`sfly run cancel --force`。\n",
            "scripts/doc-references.allow": (
                "README.md | sfly run cancel --force | 下一版才有的选项\n"
            ),
        },
    )

    result = check(repo)

    assert result.returncode == 0, result.stderr
