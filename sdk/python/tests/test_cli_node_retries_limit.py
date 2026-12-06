"""场景里节点的重试次数有上限：本地检查和控制面保存、检查说同一句话。"""

from __future__ import annotations

import pytest

from sfly.cli.scenario_edit import MAX_RETRIES, _document_problems


def _document(retries: object) -> dict[str, object]:
    return {
        "nodes": [
            {"id": "entry", "kind": "entry"},
            {
                "id": "work",
                "kind": "package",
                "package": "p",
                "node": "n",
                "display_name": "重试很多次",
                "retries": retries,
            },
        ]
    }


def test_the_limit_matches_the_control_plane() -> None:
    assert MAX_RETRIES == 100


@pytest.mark.parametrize("retries", [101, 1000, 9_007_199_254_740_991])
def test_retries_over_the_limit_are_reported_with_the_node_the_field_and_the_range(
    retries: int,
) -> None:
    assert _document_problems(_document(retries)) == [
        "  nodes/1/retries（节点 work）: "
        "节点 重试很多次（work）：retries 必须是 0 到 100 之间的整数，"
        f"实际是 {retries}"
    ]


@pytest.mark.parametrize("retries", [0, 1, 100])
def test_retries_within_the_limit_are_accepted(retries: int) -> None:
    assert _document_problems(_document(retries)) == []
