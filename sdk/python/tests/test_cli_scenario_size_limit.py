"""场景文档超过大小上限（控制面 400 `invalid_document`）时，CLI 原样给出控制面的说明。"""

from __future__ import annotations

from sfly.cli.client import ApiError
from sfly.cli.scenario_edit import explain_save_error
from sfly.cli.scenario_ops import _explain

MESSAGE = "场景文档太大：序列化之后超过 2097152 字节的上限。把它拆成子流程或几个更小的场景。"


def test_a_scenario_edit_over_the_size_limit_shows_the_control_plane_message_unchanged() -> None:
    error = ApiError(
        400,
        "invalid_document",
        MESSAGE,
        [{"code": "custom", "path": ["document"], "message": MESSAGE}],
    )
    shown = _explain(error, "s1", 3, explicit_base=False)
    assert shown.code == "invalid_document"
    assert shown.message == MESSAGE


def test_a_push_over_the_size_limit_lists_the_message_at_the_document() -> None:
    error = ApiError(
        400,
        "invalid_document",
        MESSAGE,
        [{"code": "custom", "path": ["body", "document"], "message": MESSAGE}],
    )
    shown = explain_save_error(error, "s1", 3, "scenario.json")
    assert shown.code == "invalid_document"
    assert f"  document: {MESSAGE}" in shown.message
