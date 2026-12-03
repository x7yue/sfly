"""toolcheck 两臂逐步对比（#552）：缺步、判分失败、没声明的差异都要影响退出码。"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from aeval import toolcheck
from aeval.toolcheck import EXPECT_LINES, EXPECT_P, compare_steps

STEPS = json.loads(
    (Path(toolcheck.__file__).parent.parent / "container" / "toolcheck.json").read_text()
)["steps"]


def result(error: bool, text: str) -> dict[str, Any]:
    return {"error": error, "text": text}


def good_outcome() -> dict[str, list[dict[str, Any]]]:
    """两臂都符合预期：有预期的步骤放预期的文字（要整行出现的补上那几行），别的步骤两臂都不报错。"""
    arms: dict[str, list[dict[str, Any]]] = {"a": [], "p": []}
    for step in STEPS:
        expect = EXPECT_P.get(step["id"])
        lines = "\n".join(x.replace("{cwd}", "/work") for x in EXPECT_LINES.get(step["id"], ()))
        text = f"{expect[1]}\n{lines}" if expect else "ok"
        for arm in arms:
            arms[arm].append(result(expect[0] if expect else False, text))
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


def test_a_step_that_is_not_as_expected_in_arm_a_fails_even_for_a_background_step() -> None:
    outcome = good_outcome()
    outcome["a"][index("bash_cleanup")] = result(True, "boom")
    _, failed = compare_steps(STEPS, outcome)
    assert failed == 1


def test_a_step_without_any_expectation_must_not_differ_in_whether_it_errors() -> None:
    # 剧本以后加的步骤还没有预期、也没声明差别：两臂报错情况不一样就是没声明的差异。
    steps = [{"id": "brand_new", "tool": "bash"}]
    same = {"a": [result(False, "x")], "p": [result(False, "y")]}
    assert compare_steps(steps, same)[1] == 0
    differ = {"a": [result(True, "x")], "p": [result(False, "x")]}
    rows, failed = compare_steps(steps, differ)
    assert failed == 1 and any("没声明的差异" in row for row in rows)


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
    assert set(EXPECT_LINES) <= set(EXPECT_P)
    # 只有两步有已知的生命周期差别；它们不在有预期的步骤里，带 wait 的第三步在。
    assert toolcheck.DECLARED_DIFFERENT.isdisjoint(EXPECT_P)
    assert "bash_setsid_wait_alive" in EXPECT_P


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


def test_the_setsid_wait_alive_step_is_not_a_declared_difference() -> None:
    # 剧本以 curl 失败后 echo dead 收尾，两种业务结果都正常退出：
    # A 是 200、平台臂是 000dead 不能算「只记录」。
    outcome = good_outcome()
    outcome["a"][index("bash_setsid_wait_alive")] = result(False, "200")
    outcome["p"][index("bash_setsid_wait_alive")] = result(False, "000dead")
    rows, failed = compare_steps(STEPS, outcome)
    assert failed == 1
    assert any("bash_setsid_wait_alive" in row and "否（平台臂）" in row for row in rows)


def test_the_cwd_env_step_checks_the_lines_not_just_that_hello_appears() -> None:
    # hello 来自文件内容，目录或环境错了也有：A 输出 hello、错的目录、错的 agent，平台臂是对的。
    outcome = good_outcome()
    outcome["a"][index("bash_cwd_env")] = result(False, "hello /unexpected agent=wrong")
    outcome["p"][index("bash_cwd_env")] = result(False, "agent=pi login=aeval_admin")
    rows, failed = compare_steps(STEPS, outcome)
    assert failed >= 1
    assert any("bash_cwd_env" in row and "否" in row for row in rows)


@pytest.mark.parametrize("missing", ["/work", "agent=pi login=aeval_admin", "remote"])
def test_each_stable_line_of_the_cwd_env_step_is_required_in_both_arms(missing: str) -> None:
    for arm in ("a", "p"):
        outcome = good_outcome()
        step = outcome[arm][index("bash_cwd_env")]
        step["text"] = "\n".join(x for x in step["text"].splitlines() if x != missing)
        _, failed = compare_steps(STEPS, outcome)
        assert failed == 1, (arm, missing)
