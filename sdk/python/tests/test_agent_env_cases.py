"""`agent.env`（docs/ARCHITECTURE.md §5.1）的两个读取端之一：SDK 命令行。

另一个读取端是 Agent（agent/src/home.rs 的 `parse_env_file`，测试在同一个文件的 `mod tests`）。
两端各有一份读取实现，跑同一份用例表 testdata/agent-env-cases.json：每行的条目、格式不对的行、
值为空、引号、断行字符和两侧去掉的空白。每端先断言自己那份，再断言两端读同一个文件
——把 Agent 的有序条目按顺序覆盖成对象（同名的后一个赢）应与这里读出的有效配置相同。
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from sfly.cli.home import parse_env_file

TESTDATA = Path(__file__).resolve().parents[3] / "testdata"
CASES: Any = json.loads((TESTDATA / "agent-env-cases.json").read_text(encoding="utf-8"))


def all_cases() -> list[dict[str, Any]]:
    """正常用例和已知差异，断言方式相同。"""
    cases: list[dict[str, Any]] = CASES["cases"]
    known: list[dict[str, Any]] = CASES["known_differences"]
    assert cases, "用例表里没有用例"
    return cases + known


@pytest.mark.parametrize("case", all_cases(), ids=lambda case: case["name"])
def test_reads_the_shared_agent_env_cases(case: dict[str, Any]) -> None:
    effective = parse_env_file(case["text"])
    assert effective == case["python"]["effective"], "有效配置"

    # 两端读同一个文件：Agent 的有序条目按顺序覆盖（同名的后一个赢）应与这里的有效配置相同。
    folded: dict[str, str] = {}
    for key, value in case["rust"]["entries"]:
        folded[key] = value
    assert folded == effective, "覆盖后应与 Agent 的条目相同"
