"""单个文件不超过 1000 行的检查（scripts/check_file_lines.py，#844）：在临时的 git 仓库上跑。"""

from __future__ import annotations

import importlib.util
import os
import subprocess
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "check_file_lines.py"
spec = importlib.util.spec_from_file_location("check_file_lines", SCRIPT)
assert spec is not None and spec.loader is not None
check_file_lines = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check_file_lines)


def repo(root: Path, files: dict[str, int], allow: str | None = None) -> Path:
    """一个 git 仓库：`files` 是路径和行数，`allow` 是放行清单的内容；都加进索引。"""
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    for path, lines in files.items():
        file = root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("x\n" * lines)
    if allow is not None:
        (root / "scripts").mkdir(exist_ok=True)
        (root / "scripts" / "file-lines.allow").write_text(allow)
    subprocess.run(["git", "add", "-A"], cwd=root, check=True)
    return root


def run(root: Path, capsys: pytest.CaptureFixture[str]) -> tuple[int, str]:
    code = check_file_lines.main(["--directory", str(root)])
    return code, capsys.readouterr().out


def test_a_new_1001_line_file_fails_and_says_which_file_and_how_long(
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


def test_tests_and_docs_count_too(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    files = {
        "apps/server/test/x.test.ts": 1200,
        "tests/test_y.py": 1001,
        "docs/guide/page.md": 1001,
    }
    code, out = run(repo(tmp_path, files), capsys)
    assert code == 1
    for path in files:
        assert f"{path}: " in out


def test_generated_code_data_locks_and_the_named_docs_are_not_checked(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    files = {
        "packages/proto/src/gen/sfly/agent/v1/agent_pb.ts": 3000,
        "packages/client/src/generated/types.ts": 3000,
        "apps/server/drizzle/0001_init.sql": 3000,
        "testdata/cases.json": 3000,
        "pnpm-lock.yaml": 3000,
        "docs/guide/sdk-reference.md": 3000,
        "docs/prototype/frontend-v2.html": 3000,
    }
    assert run(repo(tmp_path, files), capsys) == (0, "")


def test_untracked_files_and_symlinks_are_not_checked(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    root = repo(tmp_path, {"docs/guide/sdk-reference.md": 3000})
    (root / "scratch.ts").write_text("x\n" * 2000)
    link = root / "sdk" / "reference.md"
    link.parent.mkdir()
    os.symlink("../docs/guide/sdk-reference.md", link)
    subprocess.run(["git", "add", "sdk"], cwd=root, check=True)
    assert run(root, capsys) == (0, "")


def test_a_listed_file_may_shrink_but_not_grow_past_its_registered_lines(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    allow = "agent/src/logs.rs | 2885 | #844 待拆\nsrc/big.ts | 1500 | 等 #1 合入\n"
    root = repo(tmp_path, {"agent/src/logs.rs": 2000, "src/big.ts": 1501}, allow)
    code, out = run(root, capsys)
    assert code == 1
    assert "logs.rs" not in out
    assert "src/big.ts: 1501 行，比放行清单里登记的 1500 行还多" in out


def test_a_listed_file_that_is_split_or_gone_must_leave_the_list(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    allow = "src/split.ts | 1200 | #844 待拆\nsrc/gone.ts | 1100 | #844 待拆\n"
    code, out = run(repo(tmp_path, {"src/split.ts": 1000}, allow), capsys)
    assert code == 1
    assert "src/split.ts 现在 1000 行，已经在 1000 行以内。删掉这一行" in out
    assert "src/gone.ts 已经不在了" in out


@pytest.mark.parametrize(
    ("line", "said"),
    [
        ("src/big.ts | 1500 |", "没有写原因"),
        ("src/big.ts | 1500", "写法不对"),
        ("src/big.ts | lots | 原因", "写法不对"),
    ],
)
def test_every_list_line_needs_a_reason_and_the_right_shape(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], line: str, said: str
) -> None:
    code, out = run(repo(tmp_path, {"src/big.ts": 1500}, f"# 说明\n\n{line}\n"), capsys)
    assert code == 1
    assert said in out


def test_a_file_listed_twice_fails(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    allow = "src/big.ts | 1500 | 一\nsrc/big.ts | 1500 | 二\n"
    code, out = run(repo(tmp_path, {"src/big.ts": 1500}, allow), capsys)
    assert code == 1
    assert "src/big.ts 写了两行" in out


def test_the_longest_is_listed_first(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    _, out = run(repo(tmp_path, {"a.py": 1001, "b.rs": 1500}), capsys)
    assert out.index("b.rs") < out.index("a.py")
