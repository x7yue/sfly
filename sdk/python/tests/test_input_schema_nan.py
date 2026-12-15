"""NaN 这一侧的单端用例：JSON 写不出 NaN，共用用例表里放不进去（见表里 $comment）。"""

from __future__ import annotations

import pytest

from sfly.inputs import input_problems


@pytest.mark.parametrize(
    ("schema", "expected"),
    [
        (
            {"type": "object", "properties": {"v": {"type": "number"}}},
            "输入 v 应为 number，实际是 NaN",
        ),
        (
            {"type": "object", "properties": {"v": {"type": "integer"}}},
            "输入 v 应为 integer，实际是 NaN",
        ),
    ],
    ids=["number", "integer"],
)
def test_nan_is_neither_number_nor_integer(schema: dict[str, object], expected: str) -> None:
    assert input_problems(schema, {"v": float("nan")}) == [expected]
