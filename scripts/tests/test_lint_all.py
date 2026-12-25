"""并行 lint runner（scripts/lint-all.mjs）单元测试。

验证：
1. 全部通过时按固定顺序打印每项状态与耗时，退出码 0；
2. 单个子项失败时必返回非零退出码，并输出失败子项的 stdout 与 stderr 日志（绝不吞错）；
3. 并发度上限受控（--concurrency / SFLY_LINT_CONCURRENCY），且非法参数或未知任务名返回退出码 2；
4. 默认任务清单与根 package.json 中全部 12 项 lint:* 脚本一致。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "lint-all.mjs"


def run_runner(
    *args: str,
    cwd: Path | None = None,
    env_extra: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    env = {k: v for k, v in os.environ.items() if k != "SFLY_LINT_CONCURRENCY"}
    if env_extra:
        env.update(env_extra)
    return subprocess.run(
        ["node", str(SCRIPT), *args],
        cwd=cwd or ROOT,
        capture_output=True,
        text=True,
        env=env,
        check=False,
    )


def write_pkg(tmp_path: Path, scripts: dict[str, str]) -> Path:
    pkg = tmp_path / "package.json"
    pkg.write_text(json.dumps({"name": "lint-all-test", "scripts": scripts}), encoding="utf-8")
    return pkg


def test_all_passing_tasks_report_in_fixed_order(tmp_path: Path) -> None:
    pkg = write_pkg(
        tmp_path,
        {
            "lint:a": "echo ok-a",
            "lint:b": "echo ok-b",
            "lint:c": "echo ok-c",
        },
    )

    res = run_runner(
        "--cwd",
        str(tmp_path),
        "--package-json",
        str(pkg),
        "--concurrency",
        "2",
        "lint:c",
        "lint:a",
        "lint:b",
    )

    assert res.returncode == 0, res.stderr
    lines = [line.strip() for line in res.stdout.splitlines() if line.strip().startswith("✓")]
    names = [line.split()[1] for line in lines]
    assert names == ["lint:c", "lint:a", "lint:b"]
    assert "lint: 全部通过（3 项" in res.stdout


def test_single_failing_task_returns_nonzero_and_prints_failure_logs(tmp_path: Path) -> None:
    pkg = write_pkg(
        tmp_path,
        {
            "lint:ok1": "echo fine-1",
            "lint:bad": "echo bad-stdout-marker && echo bad-stderr-marker >&2 && exit 3",
            "lint:ok2": "echo fine-2",
        },
    )

    res = run_runner(
        "--cwd",
        str(tmp_path),
        "--package-json",
        str(pkg),
        "--concurrency",
        "3",
        "lint:ok1",
        "lint:bad",
        "lint:ok2",
    )

    assert res.returncode != 0
    assert "✗ lint:bad" in res.stdout
    assert "exit 3" in res.stdout
    assert "--- lint:bad 失败详情（exit 3）---" in res.stderr
    assert "bad-stdout-marker" in res.stderr
    assert "bad-stderr-marker" in res.stderr
    assert "lint: 1/3 项失败" in res.stderr
    summary = [line.strip() for line in res.stdout.splitlines() if line.strip()[:1] in ("✓", "✗")]
    assert [line.split()[1] for line in summary] == ["lint:ok1", "lint:bad", "lint:ok2"]


def test_concurrency_limit_is_enforced(tmp_path: Path) -> None:
    # 用原子 mkdir/rmdir 记录同时在跑的进程数，避免靠耗时区间做脆弱断言。
    helper = tmp_path / "probe.py"
    helper.write_text(
        "import fcntl, json, sys, time\n"
        "from pathlib import Path\n"
        "state_file = Path(sys.argv[1])\n"
        "lock_file = Path(sys.argv[2])\n"
        "with lock_file.open('w') as lf:\n"
        "    fcntl.flock(lf, fcntl.LOCK_EX)\n"
        "    if state_file.exists():\n"
        "        data = json.loads(state_file.read_text())\n"
        "    else:\n"
        "        data = {'cur': 0, 'max': 0}\n"
        "    data['cur'] += 1\n"
        "    data['max'] = max(data['max'], data['cur'])\n"
        "    state_file.write_text(json.dumps(data))\n"
        "time.sleep(0.15)\n"
        "with lock_file.open('w') as lf:\n"
        "    fcntl.flock(lf, fcntl.LOCK_EX)\n"
        "    data = json.loads(state_file.read_text())\n"
        "    data['cur'] -= 1\n"
        "    state_file.write_text(json.dumps(data))\n",
        encoding="utf-8",
    )
    state_file = tmp_path / "state.json"
    lock_file = tmp_path / "state.lock"
    cmd = f"{sys.executable} {helper} {state_file} {lock_file}"
    pkg = write_pkg(
        tmp_path,
        {f"lint:t{i}": cmd for i in range(6)},
    )

    res = run_runner(
        "--cwd",
        str(tmp_path),
        "--package-json",
        str(pkg),
        "lint:t0",
        "lint:t1",
        "lint:t2",
        "lint:t3",
        "lint:t4",
        "lint:t5",
        env_extra={"SFLY_LINT_CONCURRENCY": "2"},
    )

    assert res.returncode == 0, res.stderr
    recorded = json.loads(state_file.read_text(encoding="utf-8"))
    assert recorded["cur"] == 0
    assert recorded["max"] <= 2


def test_unknown_task_and_invalid_concurrency_exit_with_code_2(tmp_path: Path) -> None:
    pkg = write_pkg(tmp_path, {"lint:ok": "echo ok"})

    unknown = run_runner("--cwd", str(tmp_path), "--package-json", str(pkg), "lint:missing")
    assert unknown.returncode == 2
    assert "未找到脚本" in unknown.stderr

    bad_flag = run_runner(
        "--cwd", str(tmp_path), "--package-json", str(pkg), "--concurrency", "0", "lint:ok"
    )
    assert bad_flag.returncode == 2

    bad_env = run_runner(
        "--cwd",
        str(tmp_path),
        "--package-json",
        str(pkg),
        "lint:ok",
        env_extra={"SFLY_LINT_CONCURRENCY": "abc"},
    )
    assert bad_env.returncode == 2


def test_default_tasks_cover_all_root_lint_scripts() -> None:
    root_pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))
    scripts = root_pkg["scripts"]
    assert scripts["lint"] == "node scripts/lint-all.mjs"

    src = SCRIPT.read_text(encoding="utf-8")
    match = re.search(r"const DEFAULT_TASKS = \[(.*?)\];", src, re.S)
    assert match, "scripts/lint-all.mjs 缺少 DEFAULT_TASKS"
    default_tasks = re.findall(r'"(lint:[^"]+)"', match.group(1))
    assert len(default_tasks) == 12
    for name in default_tasks:
        assert name in scripts, f"package.json 缺少 {name}"

    # 除单独手动运行的 lint:py-unused 外，所有 lint:* 都应包含在默认清单中
    expected = sorted(k for k in scripts if k.startswith("lint:") and k != "lint:py-unused")
    assert sorted(default_tasks) == expected
