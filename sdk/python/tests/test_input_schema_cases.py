"""节点输入 schema 校验：用例在共用用例表 testdata/input-schema-cases.json 里，控制面读同一张表。"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from sfly.inputs import input_problems

TESTDATA = Path(__file__).resolve().parents[3] / "testdata"
TABLE = json.loads((TESTDATA / "input-schema-cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", TABLE["cases"], ids=[case["name"] for case in TABLE["cases"]])
def test_input_problems_follow_the_shared_table(case: dict[str, Any]) -> None:
    assert input_problems(case["schema"], case["inputs"]) == case["problems"]


@pytest.mark.parametrize(
    "case",
    TABLE["divergent_cases"],
    ids=[case["name"] for case in TABLE["divergent_cases"]],
)
def test_known_differences_follow_the_shared_table(case: dict[str, Any]) -> None:
    """已知差异（表里的 known_differences）：Python 这一侧读出 py，控制面那一侧另有一份。"""
    assert input_problems(case["schema"], case["inputs"]) == case["py"]
