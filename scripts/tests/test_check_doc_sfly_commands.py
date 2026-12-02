"""文档里的 sfly 命令（scripts/doc_commands.py，#415）：对着命令行的子命令表查，
该拦的、不该拦的，放行。用的是 test_check_doc_references.py 的临时仓库；临时仓库里放一份
小的命令行（`build_parser`、`subcommands` 和 sdk/python/src/sfly/cli/__init__.py 里的
同名函数一样用），检查从它取子命令表。"""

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
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("init")
    sub.add_parser("publish")
    run = sub.add_parser("run").add_subparsers(dest="run_command")
    run.add_parser("logs")
    run.add_parser("wait")
    scenario = sub.add_parser("scenario").add_subparsers(dest="scenario_command")
    scenario.add_parser("pull")
    scenario.add_parser("push")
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
                "`sfly scenario pull --project x a`。\n"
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
