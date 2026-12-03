"""toolcheck 两臂逐步对比（#552）：缺步、判分失败、没声明的差异都要影响退出码。"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from aeval import toolcheck
from aeval.toolcheck import EXPECT_A_DIFFERENT, EXPECT_P, compare_steps

STEPS = json.loads(
    (Path(toolcheck.__file__).parent.parent / "container" / "toolcheck.json").read_text()
)["steps"]


def result(error: bool, text: str) -> dict[str, Any]:
    return {"error": error, "text": text}


def good_outcome() -> dict[str, list[dict[str, Any]]]:
    """两臂都符合预期：有预期的步骤放预期的文字，别的步骤两臂都不报错。"""
    arms: dict[str, list[dict[str, Any]]] = {"a": [], "p": []}
    for step in STEPS:
        expect_p = EXPECT_P.get(step["id"])
        expect_a = EXPECT_A_DIFFERENT.get(step["id"], expect_p)
        arms["p"].append(result(*expect_p) if expect_p else result(False, "ok"))
        arms["a"].append(result(*expect_a) if expect_a else result(False, "ok"))
    return arms


def index(step_id: str) -> int:
    return [s["id"] for s in STEPS].index(step_id)


def test_both_arms_as_expected_passes() -> None:
    rows, failed = compare_steps(STEPS, good_outcome())
    assert failed == 0
    assert len(rows) == len(STEPS) + 2


def test_a_step_missing_in_arm_a_fails_even_when_the_platform_arm_is_fine() -> None:
    outcome = good_outcome()
    del outcome["a"][index("read_back")]
    _, failed = compare_steps(STEPS, outcome)
    assert failed > 0


def test_arm_a_not_as_expected_fails() -> None:
    outcome = good_outcome()
    outcome["a"][index("edit")] = result(True, "Could not find")
    rows, failed = compare_steps(STEPS, outcome)
    assert failed == 1
    assert any("edit |" in row and "否（臂 A）" in row for row in rows)


def test_platform_arm_not_as_expected_fails() -> None:
    outcome = good_outcome()
    outcome["p"][index("read_missing")] = result(False, "fine")
    _, failed = compare_steps(STEPS, outcome)
    assert failed == 1


def test_an_undeclared_difference_fails() -> None:
    outcome = good_outcome()
    outcome["a"][index("bash_cleanup")] = result(True, "boom")
    rows, failed = compare_steps(STEPS, outcome)
    assert failed == 1
    assert any("没声明的差异" in row for row in rows)


@pytest.mark.parametrize("step_id", sorted(toolcheck.DECLARED_DIFFERENT))
def test_the_declared_differences_are_only_recorded(step_id: str) -> None:
    outcome = good_outcome()
    outcome["a"][index(step_id)] = result(False, "alive")
    outcome["p"][index(step_id)] = result(True, "000dead")
    rows, failed = compare_steps(STEPS, outcome)
    assert failed == 0
    assert any(f"| {step_id} |" in row and "已知差别" in row for row in rows)


def test_every_declared_difference_is_a_real_step() -> None:
    assert toolcheck.DECLARED_DIFFERENT <= {s["id"] for s in STEPS}
    assert set(EXPECT_P) <= {s["id"] for s in STEPS}
    assert set(EXPECT_A_DIFFERENT) <= set(EXPECT_P)


def run_with(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, passed: dict[str, bool]) -> int:
    """跑 `toolcheck.run`：两臂的会话和结果都是假的，只看退出码。"""
    outcome = good_outcome()
    monkeypatch.setattr(toolcheck, "load_models", lambda: {"fake": object()})
    monkeypatch.setattr(
        toolcheck,
        "run_session",
        lambda *_a, session_id, arm, **_k: {
            "session": session_id,
            "grade": {"passed": passed[arm]},
        },
    )
    monkeypatch.setattr(
        toolcheck,
        "step_results",
        lambda session_dir: outcome[session_dir.name.removeprefix("toolcheck-")],
    )
    monkeypatch.setattr(toolcheck, "system_prompt_has", lambda _dir, text: _prompt(text, _dir))
    evals_dir = Path(toolcheck.__file__).parent.parent
    return toolcheck.run(object(), tmp_path, evals_dir)  # type: ignore[arg-type]


def _prompt(text: str, session_dir: Path) -> bool:
    arm = session_dir.name.removeprefix("toolcheck-")
    return next(want[arm] for _label, t, want in toolcheck.PROMPT_EXPECT if t == text)


def test_run_exits_zero_when_everything_matches(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    assert run_with(monkeypatch, tmp_path, {"a": True, "p": True}) == 0


def test_run_exits_nonzero_when_the_file_grading_fails_in_either_arm(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    assert run_with(monkeypatch, tmp_path, {"a": False, "p": True}) == 1
    assert run_with(monkeypatch, tmp_path, {"a": True, "p": False}) == 1
