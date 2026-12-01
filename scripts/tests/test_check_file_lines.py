"""单个文件不超过 1000 行的检查（scripts/check_file_lines.py，#844）：在临时的 git 仓库上跑。"""

from __future__ import annotations

import importlib.util
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check_file_lines.py"
spec = importlib.util.spec_from_file_location("check_file_lines", SCRIPT)
assert spec is not None and spec.loader is not None
check_file_lines = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_file_lines)


def repo(root: Path, files: dict[str, int]) -> Path:
    """一个 git 仓库，`files` 是路径和行数，都加进索引。"""
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    for path, lines in files.items():
        file = root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("x\n" * lines)
    subprocess.run(["git", "add", "-A"], cwd=root, check=True)
    return root


def run(root: Path, capsys: pytest.CaptureFixture[str]) -> tuple[int, str]:
    code = check_file_lines.main(["--directory", str(root)])
    return code, capsys.readouterr().out


def test_a_1001_line_file_fails_and_says_which_file_and_how_long(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    code, out = run(repo(tmp_path, {"apps/web/src/big.tsx": 1001, "ok.ts": 1000}), capsys)
    assert code == 1
    assert "apps/web/src/big.tsx: 1001 行，超过 1000 行的上限" in out
    assert "ok.ts" not in out


def test_exactly_1000_lines_passes_quietly(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    assert run(repo(tmp_path, {"agent/src/lib.rs": 1000}), capsys) == (0, "")


def test_tests_count_too(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    code, out = run(
        repo(tmp_path, {"apps/server/test/x.test.ts": 1200, "tests/test_y.py": 1001}), capsys
    )
    assert code == 1
    assert "apps/server/test/x.test.ts: 1200 行" in out
    assert "tests/test_y.py: 1001 行" in out


def test_generated_code_data_and_docs_are_not_checked(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    files = {
        "packages/proto/src/gen/sfly/agent/v1/agent_pb.ts": 3000,
        "packages/client/src/generated/types.ts": 3000,
        "apps/server/drizzle/0001_init.sql": 3000,
        "testdata/cases.json": 3000,
        "pnpm-lock.yaml": 3000,
        "docs/guide/reference.md": 3000,
    }
    assert run(repo(tmp_path, files), capsys) == (0, "")


def test_untracked_files_are_not_checked(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = repo(tmp_path, {"ok.ts": 10})
    (root / "scratch.ts").write_text("x\n" * 2000)
    assert run(root, capsys) == (0, "")


def test_the_longest_is_listed_first(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    _, out = run(repo(tmp_path, {"a.py": 1001, "b.rs": 1500}), capsys)
    assert out.index("b.rs") < out.index("a.py")
