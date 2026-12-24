"""触发被拒（`secret_params_too_large`）时命令行的「下一步」（#737，#1448）。

改不了的值要改场景；用预设触发时可配合 `--param` / `--secret` 临时覆盖预设里超限的参数，
或修改预设、换一个预设；其余的是换一个更短的值触发。
"""

from __future__ import annotations

from sfly.cli.run_exec import _problems_next_step

SHOW = "sfly scenario show abc"
TOO_LARGE = [{"code": "secret_params_too_large", "message": "x"}]
PRESET = {"id": "p1", "name": "压测"}


def test_without_node_or_preset_shorten_the_value() -> None:
    assert (
        _problems_next_step(TOO_LARGE, "abc", SHOW)
        == "sfly run start abc --param <名称>=<更短的值>"
    )


def test_fixed_values_point_at_the_scenario() -> None:
    problems = [{"code": "secret_params_too_large", "message": "x", "node_id": "sub"}]
    assert _problems_next_step(problems, "abc", SHOW, PRESET) == "sfly scenario pull abc"


def test_preset_used_suggests_overriding_or_changing_preset() -> None:
    next_step = _problems_next_step(TOO_LARGE, "abc", SHOW, PRESET)
    assert next_step.startswith("sfly run start abc --preset 压测 --param <名称>=<更短的值>")
    assert "--secret" in next_step
    assert "修改预设" in next_step
    assert "换一个" in next_step


def test_other_problems_show_the_scenario() -> None:
    problems = [{"code": "param_input_type_mismatch", "message": "x"}]
    assert _problems_next_step(problems, "abc", SHOW, PRESET) == SHOW
