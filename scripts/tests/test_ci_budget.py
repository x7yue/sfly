"""CI 的时间预算（scripts/ci_budget.py，#961）：超出的标出来、只提示（退出码 0）。"""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "ci_budget.py"
spec = importlib.util.spec_from_file_location("ci_budget", SCRIPT)
assert spec is not None and spec.loader is not None
ci_budget = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ci_budget)

CONFIG = {"wall_clock": 14, "jobs": {"rust": 7, "ts-test (*)": 10.5, "check": 1}}


def job(name: str, minutes: float, conclusion: str = "success") -> dict[str, object]:
    end = f"2026-12-01T00:{int(minutes):02d}:{round((minutes % 1) * 60):02d}Z"
    return {
        "name": name,
        "conclusion": conclusion,
        "started_at": "2026-12-01T00:00:00Z",
        "completed_at": end,
    }


def test_a_job_over_its_budget_is_marked_and_warned() -> None:
    lines, warnings = ci_budget.job_report(CONFIG, [job("rust", 8), job("check", 0.5)])

    assert "| rust | 8.0 | 7 | **超出** |" in lines
    assert "| check | 0.5 | 1 |  |" in lines
    [warning] = warnings
    assert "job「rust」用了 8.0 分钟，超过预算 7 分钟" in warning
    assert "ci-budgets.json" in warning


def test_a_job_within_its_budget_is_not_warned() -> None:
    lines, warnings = ci_budget.job_report(CONFIG, [job("rust", 6.5)])

    assert "| rust | 6.5 | 7 |  |" in lines
    assert warnings == []


def test_matrix_jobs_match_a_wildcard_budget() -> None:
    lines, warnings = ci_budget.job_report(
        CONFIG, [job("ts-test (server 1/3)", 9), job("ts-test (packages)", 11)]
    )

    assert "| ts-test (packages) | 11.0 | 10.5 | **超出** |" in lines
    assert "| ts-test (server 1/3) | 9.0 | 10.5 |  |" in lines
    assert len(warnings) == 1


def test_a_job_without_a_budget_asks_for_one() -> None:
    lines, warnings = ci_budget.job_report(CONFIG, [job("new-job", 2)])

    assert "| new-job | 2.0 | — | 没有预算 |" in lines
    [warning] = warnings
    assert "job「new-job」没有预算" in warning


def test_skipped_jobs_unfinished_jobs_and_this_job_are_left_out() -> None:
    running = {"name": "rust", "conclusion": None, "started_at": "2026-12-01T00:00:00Z"}
    lines, warnings = ci_budget.job_report(
        CONFIG,
        [job("e2e (1/4)", 3, "skipped"), running, job("CI 时间预算", 99)],
        self_name="CI 时间预算",
    )

    assert not [line for line in lines if line.startswith("| ") and "job |" not in line]
    assert warnings == []


def test_the_wall_clock_is_measured_from_the_start_to_the_last_job_and_checked() -> None:
    run = {"run_started_at": "2026-11-30T23:58:00Z"}
    lines, warnings = ci_budget.job_report(CONFIG, [job("rust", 6), job("check", 13)], run)

    assert "墙钟（从开始到最后一个 job 结束，排队也算）：15.0 分钟，预算 14 分钟，**超出**" in lines
    assert any("墙钟 15.0 分钟，超过预算 14 分钟" in warning for warning in warnings)


def vitest_report(path: Path, suites: dict[str, float]) -> None:
    body = "".join(f'<testsuite name="{name}" time="{t}"/>' for name, t in suites.items())
    path.write_text(f"<testsuites>{body}</testsuites>")


def pytest_report(path: Path, cases: list[tuple[str, float]]) -> None:
    body = "".join(f'<testcase file="{file}" name="t" time="{t}"/>' for file, t in cases)
    path.write_text(f'<testsuites><testsuite name="pytest">{body}</testsuite></testsuites>')


def test_file_times_come_from_vitest_suites_and_summed_pytest_cases(tmp_path: Path) -> None:
    vitest_report(tmp_path / "vitest@apps@server@1.xml", {"test/a.test.ts": 31.5})
    vitest_report(tmp_path / "vitest@packages@schema@x.xml", {"test/b.test.ts": 2})
    pytest_report(
        tmp_path / "pytest.xml", [("scripts/tests/test_c.py", 20), ("scripts/tests/test_c.py", 15)]
    )

    assert ci_budget.file_seconds(tmp_path) == {
        "apps/server/test/a.test.ts": 31.5,
        "packages/schema/test/b.test.ts": 2.0,
        "scripts/tests/test_c.py": 35.0,
    }


def test_a_slow_new_test_file_without_a_reason_is_warned() -> None:
    seconds = {"apps/server/test/slow.test.ts": 45.0, "apps/server/test/old.test.ts": 200.0}
    lines, warnings = ci_budget.file_report(seconds, ["apps/server/test/slow.test.ts"], "改了别的")

    assert "| `apps/server/test/slow.test.ts` | 45 | **没有写原因** |" in lines
    [warning] = warnings
    assert "新加的测试文件 apps/server/test/slow.test.ts 跑了 45 秒，超过 30 秒" in warning
    assert "PR 正文" in warning


def test_a_slow_new_test_file_named_in_the_pr_body_is_listed_but_not_warned() -> None:
    seconds = {"apps/server/test/slow.test.ts": 45.0}
    lines, warnings = ci_budget.file_report(
        seconds, ["apps/server/test/slow.test.ts"], "slow.test.ts 要起真实的 Agent，所以要 45 秒"
    )

    assert "| `apps/server/test/slow.test.ts` | 45 | 正文里提到了 |" in lines
    assert warnings == []


@pytest.mark.parametrize(
    "seconds",
    [
        {"apps/server/test/fast.test.ts": 29.9},
        {"apps/server/test/other.test.ts": 300.0},
    ],
    ids=["new-but-fast", "slow-but-not-new"],
)
def test_fast_new_files_and_slow_old_files_are_not_listed(seconds: dict[str, float]) -> None:
    lines, warnings = ci_budget.file_report(seconds, ["apps/server/test/fast.test.ts"], "")

    assert lines[-1] == "没有。"
    assert warnings == []


def test_the_command_only_warns_and_exits_zero(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    (tmp_path / "jobs.json").write_text(json.dumps({"jobs": [job("rust", 9)]}))

    code = ci_budget.main(
        [
            "jobs",
            "--budgets",
            str(ROOT / ".github/workflows/ci-budgets.json"),
            "--jobs",
            str(tmp_path / "jobs.json"),
        ]
    )

    assert code == 0
    assert "::warning::CI 时间预算：job「rust」" in capsys.readouterr().err


def test_every_job_in_ci_yml_has_a_budget() -> None:
    config = json.loads((ROOT / ".github/workflows/ci-budgets.json").read_text(encoding="utf-8"))
    names = [
        "rust",
        "py",
        "ts",
        "ts-test (packages)",
        "ts-test (server 1/3)",
        "package (smoke)",
        "package (two-projects)",
        "package (accept)",
        "package (eval)",
        "e2e (1/4)",
        "check",
        "e2e",
    ]
    assert [name for name in names if ci_budget.budget_for(name, config["jobs"]) is None] == []
