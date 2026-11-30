#!/usr/bin/env python3
"""CI 的时间预算（#961）：只提示，不挡合入。

CI 的最后一个 job（`budget`）调用它，结果写进运行摘要（`$GITHUB_STEP_SUMMARY`），
超出的同时打一行 `::warning`：

- `jobs`：这次运行里每个 job 的用时和整次的墙钟，对照 `.github/workflows/ci-budgets.json`。
  超过预算的标出来；
  没有预算的 job 也标出来（新加 job 时在那个文件里加一项）。
- `files`：PR 新加的测试文件（PR 的文件列表里状态是 added 的），
  按测试报告（JUnit XML）算出每个文件跑了多久，
  超过 30 秒的标出来，要在 PR 正文里写明原因；正文里已经提到这个文件的写「正文里提到了」。

两个子命令的退出码都是 0（报告读不了、输入不对时是 2）：超出预算不让 CI 变红。

测试报告的来源和文件名（CI 里放进同一个目录）：
- vitest：每个包的 `junit-results.xml`，复制成 `vitest@<包的目录，/ 换成 @>@<随便>.xml`，例如
  `vitest@apps@server@1.xml`。testsuite 的 name 是相对包目录的测试文件，
  time 包含这个文件的 beforeAll 等钩子。
- pytest：`pytest*.xml`（`-o junit_family=xunit1`），testcase 的 file 是相对仓库根目录的路径，
  time 包含 fixture 的准备和收尾；
  同一个文件的用例时间加起来。

用法：
  ci_budget.py jobs  --budgets <ci-budgets.json> --jobs <jobs.json> [--run <run.json>]
                     [--self <本 job 的名字>]
  ci_budget.py files --junit <目录> --added <新加文件的列表> [--body <PR 正文>] [--limit 30]
`jobs.json` 是 `GET /repos/{owner}/{repo}/actions/runs/{id}/attempts/{n}/jobs` 的响应
（`jobs` 数组），`run.json` 是 `GET …/actions/runs/{id}/attempts/{n}` 的响应
（墙钟从它的 `run_started_at` 算到最后一个 job 结束）。
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import sys
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path

FILE_LIMIT_S = 30.0


def _time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _minutes(seconds: float) -> str:
    return f"{seconds / 60:.1f}"


def budget_for(name: str, budgets: dict[str, float]) -> float | None:
    """job 的预算（分钟）：先找名字完全一样的，再按通配（`ts-test (*)`）找第一个对上的。"""
    if name in budgets:
        return budgets[name]
    for pattern, minutes in budgets.items():
        if fnmatch.fnmatchcase(name, pattern):
            return minutes
    return None


def job_report(
    config: dict[str, object],
    jobs: list[dict[str, object]],
    run: dict[str, object] | None = None,
    self_name: str | None = None,
) -> tuple[list[str], list[str]]:
    """返回 (摘要的 Markdown 行, warning 行)。
    只看已经结束、没被跳过的 job；`self_name` 是正在跑的这个 job，不算。"""
    budgets = config["jobs"]
    assert isinstance(budgets, dict)
    rows: list[str] = []
    warnings: list[str] = []
    ends: list[datetime] = []
    for job in sorted(jobs, key=lambda j: str(j["name"])):
        name = str(job["name"])
        if name == self_name or job.get("conclusion") == "skipped":
            continue
        started, completed = job.get("started_at"), job.get("completed_at")
        if not isinstance(started, str) or not isinstance(completed, str):
            continue
        end = _time(completed)
        ends.append(end)
        seconds = (end - _time(started)).total_seconds()
        budget = budget_for(name, budgets)
        if budget is None:
            mark = "没有预算"
            warnings.append(
                f"CI 时间预算：job「{name}」没有预算（用了 {_minutes(seconds)} 分钟）。"
                "在 .github/workflows/ci-budgets.json 的 jobs 里加一项"
            )
        elif seconds > budget * 60:
            mark = "**超出**"
            warnings.append(
                f"CI 时间预算：job「{name}」用了 {_minutes(seconds)} 分钟，"
                f"超过预算 {budget:g} 分钟。看看这次是哪一步变慢了（运行摘要里有各 job 的用时）；"
                "确实要这么久的，改 .github/workflows/ci-budgets.json 并在 PR 里说明"
            )
        else:
            mark = ""
        shown = "—" if budget is None else f"{budget:g}"
        rows.append(f"| {name} | {_minutes(seconds)} | {shown} | {mark} |")
    lines = ["## CI 时间预算（只提示，不挡合入）", ""]
    wall = config.get("wall_clock")
    if run is not None and isinstance(run.get("run_started_at"), str) and ends:
        seconds = (max(ends) - _time(str(run["run_started_at"]))).total_seconds()
        over = isinstance(wall, (int, float)) and seconds > wall * 60
        lines.append(
            f"墙钟（从开始到最后一个 job 结束，排队也算）：{_minutes(seconds)} 分钟"
            + (f"，预算 {wall:g} 分钟" if isinstance(wall, (int, float)) else "")
            + ("，**超出**" if over else "")
        )
        lines.append("")
        if over:
            warnings.append(
                f"CI 时间预算：这次运行的墙钟 {_minutes(seconds)} 分钟，超过预算 {wall:g} 分钟"
            )
    lines += ["| job | 用时（分钟） | 预算 | |", "|---|---|---|---|", *rows]
    return lines, warnings


def file_seconds(junit_dir: Path) -> dict[str, float]:
    """测试报告目录里每个测试文件（相对仓库根目录）跑了多少秒。"""
    totals: dict[str, float] = {}
    for report in sorted(junit_dir.rglob("*.xml")):
        root = ET.parse(report).getroot()
        if report.name.startswith("vitest@"):
            package = "/".join(report.stem.split("@")[1:-1])
            for suite in root.iter("testsuite"):
                name, time = suite.get("name"), suite.get("time")
                if name and time:
                    path = f"{package}/{name}" if package else name
                    totals[path] = totals.get(path, 0.0) + float(time)
        elif report.name.startswith("pytest"):
            for case in root.iter("testcase"):
                file, time = case.get("file"), case.get("time")
                if file and time:
                    totals[file] = totals.get(file, 0.0) + float(time)
    return totals


def file_report(
    seconds: dict[str, float], added: list[str], body: str, limit: float = FILE_LIMIT_S
) -> tuple[list[str], list[str]]:
    """PR 新加的测试文件里跑了超过 `limit` 秒的：返回 (摘要的 Markdown 行, warning 行)。"""
    slow = sorted(
        ((path, seconds[path]) for path in set(added) if seconds.get(path, 0.0) > limit),
        key=lambda item: -item[1],
    )
    lines = [f"## 新加的测试文件里跑了超过 {limit:g} 秒的", ""]
    warnings: list[str] = []
    if not slow:
        lines.append("没有。")
        return lines, warnings
    lines += ["| 文件 | 秒 | PR 正文 |", "|---|---|---|"]
    for path, took in slow:
        mentioned = path in body or Path(path).name in body
        lines.append(
            f"| `{path}` | {took:.0f} | {'正文里提到了' if mentioned else '**没有写原因**'} |"
        )
        if not mentioned:
            warnings.append(
                f"CI 时间预算：新加的测试文件 {path} 跑了 {took:.0f} 秒，超过 {limit:g} 秒。"
                "在 PR 正文里写明为什么要这么久（提到这个文件名），或者把它变快"
            )
    return lines, warnings


def _emit(lines: list[str], warnings: list[str]) -> None:
    print("\n".join(lines))
    for warning in warnings:
        print(f"::warning::{warning}", file=sys.stderr)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="ci_budget.py")
    sub = parser.add_subparsers(dest="command", required=True)
    jobs = sub.add_parser("jobs")
    jobs.add_argument("--budgets", required=True, type=Path)
    jobs.add_argument("--jobs", required=True, type=Path)
    jobs.add_argument("--run", type=Path)
    jobs.add_argument("--self")
    files = sub.add_parser("files")
    files.add_argument("--junit", required=True, type=Path)
    files.add_argument("--added", required=True, type=Path)
    files.add_argument("--body", type=Path)
    files.add_argument("--limit", type=float, default=FILE_LIMIT_S)
    args = parser.parse_args(argv)
    try:
        if args.command == "jobs":
            config = json.loads(args.budgets.read_text(encoding="utf-8"))
            listed = json.loads(args.jobs.read_text(encoding="utf-8"))["jobs"]
            run = json.loads(args.run.read_text(encoding="utf-8")) if args.run else None
            _emit(*job_report(config, listed, run, args.self))
        else:
            added = [
                line.strip()
                for line in args.added.read_text(encoding="utf-8").splitlines()
                if line.strip()
            ]
            body = args.body.read_text(encoding="utf-8") if args.body else ""
            _emit(*file_report(file_seconds(args.junit), added, body, args.limit))
    except (OSError, ValueError, KeyError, ET.ParseError) as error:
        print(f"ci_budget.py：读不了输入：{error}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
